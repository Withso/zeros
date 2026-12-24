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
    case repository, status, owner
    case recency = "lastUpdated"
    case pullRequest, none
}

/// Whose work a workspace is: yours, or a teammate's that you follow.
nonisolated enum WorkspaceOwner: String, Codable, CaseIterable, Sendable {
    case mine, following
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
    var owners: Set<WorkspaceOwner> = []
    /// The repositories chosen in each organization, by its id.
    private(set) var repositories: [String: [String]] = [:]
    /// Only workspaces where an agent finished and nobody looked yet on this phone.
    var unreadOnly = false
    /// Only workspaces with a message started here and not sent.
    var draftOnly = false
    var grouping = WorkspaceGrouping.repository {
        didSet { if subgrouping == grouping { subgrouping = .none } }
    }
    /// What each group is split by once more.
    var subgrouping = WorkspaceGrouping.none
    var hideEmptyGroups = false
    /// The groups in the order you gave them, and those you hid, by `RowGroupKey.id`.
    private(set) var arranged: [String] = []
    private(set) var hidden: [String] = []
    var showProjectName = false
    var compact = false
    var showArchived = false
    /// Folded groups by `RowGroupKey.id`, the latest last.
    private(set) var folded: [String] = []
    /// The workspaces opened last, by their lowercase id, the latest first.
    private(set) var opened: [String] = []

    static let preferenceName = "workspace-view"
    /// How many folded, arranged or hidden groups are remembered, as on the Mac: groups that are gone leave no other trace.
    static let mostGroups = 256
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
        owners = read(.owners, start.owners)
        repositories = read(.repositories, start.repositories)
        unreadOnly = read(.unreadOnly, start.unreadOnly)
        draftOnly = read(.draftOnly, start.draftOnly)
        grouping = read(.grouping, start.grouping)
        subgrouping = read(.subgrouping, start.subgrouping)
        hideEmptyGroups = read(.hideEmptyGroups, start.hideEmptyGroups)
        arranged = read(.arranged, start.arranged)
        hidden = read(.hidden, start.hidden)
        showProjectName = read(.showProjectName, start.showProjectName)
        compact = read(.compact, start.compact)
        showArchived = read(.showArchived, start.showArchived)
        folded = read(.folded, start.folded)
        opened = read(.opened, start.opened)
    }

    /// Archived workspaces join the list: as the last status unless you hid it, else when the menu shows them.
    var includesArchived: Bool { grouping == .status ? !hides(.archived) : showArchived }

    /// The menu and its submenus, each with a Reset of its own.
    enum Menu { case all, sort, filter, statuses, repositories, pullRequests, owners, group, subgroup, show }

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
        if covers(.filter, .owners) { owners = start.owners }
        if covers(.filter) {
            unreadOnly = start.unreadOnly
            draftOnly = start.draftOnly
        }
        if covers(.group) {
            grouping = start.grouping
            hideEmptyGroups = start.hideEmptyGroups
            arranged = start.arranged
            hidden = start.hidden
        }
        if covers(.group, .subgroup) { subgrouping = start.subgrouping }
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

    /// Whether a row fits every filter but the one on its repository. Of its pull requests one is enough.
    func fits(_ row: RowFacts) -> Bool {
        let states: [PullRequestState?] = row.pullRequests.isEmpty ? [nil] : row.pullRequests
        return (statuses.isEmpty || statuses.contains(row.status))
            && (pullRequests.isEmpty || states.contains(where: pullRequests.contains))
            && (owners.isEmpty || owners.contains(row.owner))
            && (!unreadOnly || row.unread) && (!draftOnly || row.draft)
    }

    /// The same choices where nobody shares workspaces, so there is no owner to choose by.
    var withoutOwners: Self {
        var view = self
        view.owners = []
        if view.subgrouping == .owner { view.subgrouping = .none }
        if view.grouping == .owner { view.grouping = .repository }
        return view
    }

    /// Archived can be hidden only as a status: under the other groupings the menu's own switch shows it.
    func hides(_ group: RowGroupKey) -> Bool {
        hidden.contains(group.id) && (group != .archived || grouping == .status)
    }

    /// Set, never flipped, like a fold.
    mutating func hide(_ group: RowGroupKey, _ hides: Bool) {
        hidden.removeAll { $0 == group.id }
        if hides { hidden = Array((hidden + [group.id]).suffix(Self.mostGroups)) }
    }

    /// Those of other groupings and organizations stay hidden.
    mutating func unhide(_ groups: [RowGroupKey]) {
        let ids = Set(groups.map(\.id))
        hidden.removeAll { ids.contains($0) }
    }

    /// The groups in the order you gave them, then the others as they come.
    func inOrder(_ groups: [RowGroupKey]) -> [RowGroupKey] {
        let rank = Dictionary(arranged.enumerated().map { ($0.element, $0.offset) }, uniquingKeysWith: { first, _ in first })
        return groups.enumerated().sorted { left, right in
            (rank[left.element.id] ?? arranged.count + left.offset) < (rank[right.element.id] ?? arranged.count + right.offset)
        }.map(\.element)
    }

    /// Those of other groupings and organizations keep their places behind these.
    mutating func arrange(_ groups: [RowGroupKey]) {
        let ids = groups.map(\.id)
        arranged = Array((ids + arranged.filter { !ids.contains($0) }).prefix(Self.mostGroups))
    }

    static func decoded(_ data: Data?) -> Self? {
        data.flatMap { try? JSONDecoder().decode(Self.self, from: $0) }
    }

    func folds(_ group: RowGroupKey) -> Bool { folded.contains(group.id) }

    /// Set, never flipped: the change can be made again on the saved copy, which may hold the group the other way.
    mutating func fold(_ group: RowGroupKey, _ folds: Bool) {
        folded.removeAll { $0 == group.id }
        if folds { folded = Array((folded + [group.id]).suffix(Self.mostGroups)) }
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
nonisolated indirect enum RowGroupKey: Hashable, Sendable {
    /// Every row of an ungrouped list, which has no heading.
    case all
    case repository(String)
    case status(WorkspaceAgentStatus)
    case owner(WorkspaceOwner)
    case pullRequest(PullRequestState?)
    case recency(RecencyGroup)
    case archived
    /// A group inside another, under the menu's Sub-group.
    case part(RowGroupKey, of: RowGroupKey)

    var repository: String? {
        if case .repository(let name) = self { name } else { nil }
    }

    /// What a folded group is remembered by.
    var id: String {
        switch self {
        case .all: "all"
        case .repository(let name): "repository:" + name.lowercased()
        case .status(let status): "status:" + status.rawValue
        case .owner(let owner): "owner:" + owner.rawValue
        case .pullRequest(let state): "pull-request:" + (state?.rawValue ?? "none")
        case .recency(let group): "last-updated:\(group)"
        case .archived: "archived"
        case .part(let part, let whole): whole.id + "/" + part.id
        }
    }

    var title: String {
        switch self {
        case .all: ""
        case .repository(let name): name.repositoryName
        case .status(.needsYou): String(localized: "Needs you")
        case .status(.working): String(localized: "Working")
        case .status(.idle): String(localized: "Idle")
        case .owner(.mine): String(localized: "Mine")
        case .owner(.following): String(localized: "Following")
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
        case .part(let part, _): part.title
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
    var owner = WorkspaceOwner.mine
    var unread = false
    var draft = false
}

nonisolated struct RowGroup<Row> {
    let key: RowGroupKey
    let rows: [Row]
    /// The same rows split once more, where the menu has a sub-group.
    var parts: [RowGroup] = []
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
        let groups = Groups(by: view.grouping, of: live.map(\.facts), now: now, calendar: calendar)
        let parts = view.grouping == .none || view.subgrouping == .none ? nil
            : Groups(by: view.subgrouping, of: live.map(\.facts), now: now, calendar: calendar)
        let fitting = live.filter { view.fits($0.facts) }.sorted(in: view, by: \.facts)
        let grouped = Dictionary(grouping: fitting) { groups.key(of: $0.facts) }
        let keepsEmpty = view.grouping == .repository && !view.hideEmptyGroups
        let archived = known.filter(\.facts.archived).map(\.row)
        return view.inOrder(groups.order).filter { !view.hides($0) }.compactMap { key in
            guard let entries = grouped[key] ?? (keepsEmpty ? [] : nil) else { return nil }
            guard let parts else { return RowGroup(key: key, rows: entries.map(\.row)) }
            let split = Dictionary(grouping: entries) { parts.key(of: $0.facts) }
            return RowGroup(key: key, rows: entries.map(\.row), parts: parts.order.compactMap { part in
                split[part].map { RowGroup(key: .part(part, of: key), rows: $0.map(\.row)) }
            })
        } + (archived.isEmpty || view.hides(.archived) ? [] : [RowGroup(key: .archived, rows: archived)])
    }

    /// Every group of the grouping in your order, the hidden ones too, with how many rows it holds before the filters.
    /// Archived, the last status, can be hidden but not moved, and is not counted.
    static func arrangement(of rows: [RowFacts], in view: WorkspaceView, now: Date,
                            calendar: Calendar = .current) -> [(key: RowGroupKey, count: Int?)] {
        let live = rows.filter { !$0.archived }
        let groups = Groups(by: view.grouping, of: live, now: now, calendar: calendar)
        let counts = Dictionary(grouping: live, by: groups.key).mapValues(\.count)
        return view.inOrder(groups.order).map { ($0, counts[$0] ?? 0) } + (view.grouping == .status ? [(.archived, nil)] : [])
    }

    /// The groups of one grouping, in the Mac's order, and which one a row belongs to. Repositories stand in the order of
    /// their latest row.
    private struct Groups {
        let order: [RowGroupKey]
        private let grouping: WorkspaceGrouping
        private let now: Date
        private let calendar: Calendar
        /// One read can spell a repository's owner differently from another: the first spelling names the group.
        private var spelled: [String: RowGroupKey] = [:]

        init(by grouping: WorkspaceGrouping, of rows: [RowFacts], now: Date, calendar: Calendar) {
            self.grouping = grouping
            self.now = now
            self.calendar = calendar
            switch grouping {
            case .repository:
                var repositories: [RowGroupKey] = []
                for name in rows.map(\.repository) where spelled[name.lowercased()] == nil {
                    repositories.append(.repository(name))
                    spelled[name.lowercased()] = .repository(name)
                }
                order = repositories
            case .status: order = WorkspaceAgentStatus.allCases.map(RowGroupKey.status)
            case .owner: order = WorkspaceOwner.allCases.map(RowGroupKey.owner)
            case .recency: order = RecencyGroup.allCases.map(RowGroupKey.recency)
            case .pullRequest: order = PullRequestState.allCases.map(RowGroupKey.pullRequest) + [.pullRequest(nil)]
            case .none: order = [.all]
            }
        }

        func key(of row: RowFacts) -> RowGroupKey {
            switch grouping {
            case .repository: spelled[row.repository.lowercased()] ?? .repository(row.repository)
            case .status: .status(row.status)
            case .owner: .owner(row.owner)
            case .recency: .recency(RecencyGroup.of(row.updated, now: now, calendar: calendar))
            case .pullRequest: .pullRequest(row.pullRequests.first)
            case .none: .all
            }
        }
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
