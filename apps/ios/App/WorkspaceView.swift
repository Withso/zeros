import Foundation
import ZerosCore

extension String {
    /// "owner/name" shows as "name", like the Mac sidebar's repository groups.
    nonisolated var repositoryName: String { split(separator: "/").last.map(String.init) ?? self }
}

/// The order of Home's rows: the Mac View menu's Sort.
nonisolated enum WorkspaceSort: String, Codable, CaseIterable, Sendable {
    case updated, created, name
}

/// How Home groups its rows, in the order of the Mac View menu's Group.
nonisolated enum WorkspaceGrouping: String, Codable, CaseIterable, Sendable {
    case repository, status
    case recency = "lastUpdated"
    case pullRequest, none
}

/// The Mac's View menu as the phone keeps it, with the groups folded away and, for Search, the workspaces opened last.
/// Kept on this iPhone for the account, so the choice outlives a relaunch and leaves at sign-out.
nonisolated struct WorkspaceView: Codable, Equatable, Sendable {
    var sort = WorkspaceSort.updated
    /// The order turned around: the oldest first, or Z to A.
    var reversed = false
    /// What needs you stands first in every group. The Mac starts with this off, the phone with it on.
    var needsYouOnTop = true
    /// The filters. A workspace shows when it fits each one in use; the values chosen in one are alternatives.
    var statuses: Set<WorkspaceAgentStatus> = []
    /// Nil stands for a workspace without a pull request.
    var pullRequests: Set<PullRequestState?> = []
    /// The repositories chosen in each organization, by its id.
    private(set) var repositories: [String: [String]] = [:]
    var grouping = WorkspaceGrouping.repository
    var hideEmptyGroups = false
    var showProjectName = false
    var compact = false
    var showArchived = false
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
        let saved = try decoder.container(keyedBy: CodingKeys.self), start = Self()
        func read<Value: Decodable>(_ key: CodingKeys, _ fallback: Value) -> Value {
            ((try? saved.decodeIfPresent(Value.self, forKey: key)) ?? nil) ?? fallback
        }
        sort = read(.sort, start.sort)
        reversed = read(.reversed, start.reversed)
        needsYouOnTop = read(.needsYouOnTop, start.needsYouOnTop)
        statuses = read(.statuses, start.statuses)
        pullRequests = read(.pullRequests, start.pullRequests)
        repositories = read(.repositories, start.repositories)
        grouping = read(.grouping, start.grouping)
        hideEmptyGroups = read(.hideEmptyGroups, start.hideEmptyGroups)
        showProjectName = read(.showProjectName, start.showProjectName)
        compact = read(.compact, start.compact)
        showArchived = read(.showArchived, start.showArchived)
        folded = read(.folded, start.folded)
        opened = read(.opened, start.opened)
    }

    /// Archived workspaces join the list: always as the last status, else when the menu shows them.
    var includesArchived: Bool { grouping == .status || showArchived }

    /// The menu and its submenus, each with a Reset of its own.
    enum Menu { case all, sort, filter, statuses, repositories, pullRequests, group, show }

    /// Puts a menu's choices back to where they start, the repositories in this organization only. Folded groups are not
    /// one of them.
    mutating func reset(_ menu: Menu, in organization: String) {
        let start = Self()
        func covers(_ menus: Menu...) -> Bool { menu == .all || menus.contains(menu) }
        if covers(.sort) {
            sort = start.sort
            reversed = start.reversed
            needsYouOnTop = start.needsYouOnTop
        }
        if covers(.filter, .statuses) { statuses = start.statuses }
        if covers(.filter, .repositories) { repositories[organization] = nil }
        if covers(.filter, .pullRequests) { pullRequests = start.pullRequests }
        if covers(.group) {
            grouping = start.grouping
            hideEmptyGroups = start.hideEmptyGroups
        }
        if covers(.show) { showProjectName = start.showProjectName }
        if covers() {
            compact = start.compact
            showArchived = start.showArchived
        }
    }

    func changed(_ menu: Menu, in organization: String) -> Bool {
        var start = self
        start.reset(menu, in: organization)
        return start != self
    }

    func filters(_ repository: String, in organization: String) -> Bool {
        repositories[organization]?.contains { $0.lowercased() == repository.lowercased() } == true
    }

    /// Set, never flipped, like a fold.
    mutating func filter(_ repository: String, _ chosen: Bool, in organization: String) {
        let others = (repositories[organization] ?? []).filter { $0.lowercased() != repository.lowercased() }
        let next = chosen ? others + [repository] : others
        repositories[organization] = next.isEmpty ? nil : next
    }

    /// Whether a row fits the filters on its status and its pull requests, of which one is enough.
    func fits(_ row: RowFacts) -> Bool {
        let states: [PullRequestState?] = row.pullRequests.isEmpty ? [nil] : row.pullRequests
        return (statuses.isEmpty || statuses.contains(row.status))
            && (pullRequests.isEmpty || states.contains(where: pullRequests.contains))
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
nonisolated enum PullRequestState: String, Codable, CaseIterable, Sendable {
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
    /// Every row of an ungrouped list, which has no heading.
    case all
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
        case .all: "all"
        case .repository(let name): "repository:" + name.lowercased()
        case .status(let status): "status:" + status.rawValue
        case .pullRequest(let state): "pull-request:" + (state?.rawValue ?? "none")
        case .recency(let group): "last-updated:\(group)"
        case .archived: "archived"
        }
    }

    var title: String {
        switch self {
        case .all: ""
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
    var name: String
    var repository: String
    var status: WorkspaceAgentStatus
    var archived: Bool
    /// In the Mac's order: the first is the one it is grouped by.
    var pullRequests: [PullRequestState]
    var updated: Date?
    var created: Date?
}

nonisolated struct RowGroup<Row> {
    let key: RowGroupKey
    let rows: [Row]
}

nonisolated enum RowGroups {
    /// The rows, given latest first, that fit the View menu's filters, in its groups and order. Repositories stand in the
    /// order of their latest row whatever the order inside them; one with no row that fits keeps its heading, unless empty
    /// groups are hidden. Archived rows are always a group of their own, the last, the latest first and unfiltered.
    static func sections<Row>(_ rows: [Row], in view: WorkspaceView, organization: String, facts: (Row) -> RowFacts, now: Date,
                              calendar: Calendar = .current) -> [RowGroup<Row>] {
        let known = rows.map { (row: $0, facts: facts($0)) }
        let everyRepository = view.repositories[organization] == nil
        let live = known.filter { row in
            !row.facts.archived && (everyRepository || view.filters(row.facts.repository, in: organization))
        }
        // One read can spell a repository's owner differently from another: the first spelling names the group.
        var spelled: [String: RowGroupKey] = [:]
        var repositories: [RowGroupKey] = []
        for repository in live.map(\.facts.repository) where spelled[repository.lowercased()] == nil {
            repositories.append(.repository(repository))
            spelled[repository.lowercased()] = .repository(repository)
        }
        let groups = Dictionary(grouping: live.filter { view.fits($0.facts) }.sorted(in: view, by: \.facts)) { entry -> RowGroupKey in
            let facts = entry.facts
            return switch view.grouping {
            case .repository: spelled[facts.repository.lowercased()] ?? .repository(facts.repository)
            case .status: .status(facts.status)
            case .recency: .recency(RecencyGroup.of(facts.updated, now: now, calendar: calendar))
            case .pullRequest: .pullRequest(facts.pullRequests.first)
            case .none: .all
            }
        }
        let order: [RowGroupKey] = switch view.grouping {
        case .repository: repositories
        case .status: WorkspaceAgentStatus.allCases.map(RowGroupKey.status)
        case .recency: RecencyGroup.allCases.map(RowGroupKey.recency)
        case .pullRequest: PullRequestState.allCases.map(RowGroupKey.pullRequest) + [.pullRequest(nil)]
        case .none: [.all]
        }
        let archived = known.filter(\.facts.archived).map(\.row)
        let keepsEmpty = view.grouping == .repository && !view.hideEmptyGroups
        return order.compactMap { key in (groups[key] ?? (keepsEmpty ? [] : nil)).map { RowGroup(key: key, rows: $0.map(\.row)) } }
            + (archived.isEmpty ? [] : [RowGroup(key: .archived, rows: archived)])
    }
}

extension Array {
    /// The rows in the View menu's order. Those it doesn't tell apart keep the order they came in.
    fileprivate nonisolated func sorted(in view: WorkspaceView, by facts: (Element) -> RowFacts) -> [Element] {
        enumerated().map { (offset: $0.offset, row: $0.element, facts: facts($0.element)) }.sorted { left, right in
            let a = left.facts, b = right.facts
            if view.needsYouOnTop, (a.status == .needsYou) != (b.status == .needsYou) { return a.status == .needsYou }
            let order: ComparisonResult = switch view.sort {
            case .updated: (b.updated ?? .distantPast).compare(a.updated ?? .distantPast)
            case .created: (b.created ?? .distantPast).compare(a.created ?? .distantPast)
            case .name: a.name.localizedStandardCompare(b.name)
            }
            if order == .orderedSame { return left.offset < right.offset }
            return (order == .orderedAscending) != view.reversed
        }.map(\.row)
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
