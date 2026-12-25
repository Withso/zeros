import SwiftUI
import ZerosCore

/// The Mac's View menu: the order of Home's rows, which it shows, their groups and what they say, compact rows and archived
/// workspaces, each with a Reset at its end. A choice leaves the menu open, so the list changes behind it while you try
/// several. Saved for the account.
struct WorkspaceViewMenu: View {
    typealias Page = WorkspaceView.Menu
    let store: WorkspaceStore
    let button: CGRect
    let close: () -> Void
    /// Opens Home's sections to put them in order.
    let arrange: () -> Void
    @State private var path: [MenuCard<Page>] = []

    var body: some View {
        let view = store.homeView
        // Wider by the column for checks, so the words stay where they are as the first check comes.
        CardMenu(root: .all, path: $path, button: button, width: hasChecks(.all, view) ? 294 : 276, close: close) { page in
            Group {
                if page != .all { MenuHead(title: Text(page.title), icon: page.icon) { path.removeLast() } }
                switch page {
                case .all: all(view)
                case .sort: sort(view)
                case .filter: filter()
                case .statuses:
                    ForEach(WorkspaceAgentStatus.allCases, id: \.self) { value(RowGroupKey.status($0).title, \.statuses, $0) }
                case .repositories: repositories(view)
                case .pullRequests:
                    ForEach([nil, .draft, .open, .merged, .closed] as [PullRequestState?], id: \.self) {
                        value(RowGroupKey.pullRequest($0).title, \.pullRequests, $0)
                    }
                case .owners:
                    ForEach(WorkspaceOwner.allCases, id: \.self) { value(RowGroupKey.owner($0).title, \.owners, $0) }
                case .group: group(view)
                case .subgroup:
                    ForEach([.none] + groupings.filter { $0 != .none && $0 != view.grouping }, id: \.self) {
                        choice($0.title, $0.icon, \.subgrouping, $0)
                    }
                case .show: show(view)
                }
                reset(page)
            }
            .menuChecks(hasChecks(page, view))
        }
    }

    /// The boards keep the column for checks out of the menus that only lead on, until something in them is on.
    private func hasChecks(_ page: Page, _ view: WorkspaceView) -> Bool {
        switch page {
        case .all: view.compact || view.showArchived && view.grouping != .status
        case .filter: view.unreadOnly || view.draftOnly
        default: true
        }
    }

    @ViewBuilder private func all(_ view: WorkspaceView) -> some View {
        submenu(.sort)
        submenu(.filter)
        submenu(.group)
        submenu(.show)
        MenuDivider()
        toggle("Compact view", "lucide-rows-2", \.compact)
        // Grouped by status, Archived is a group of its own.
        if view.grouping == .status { MenuRow(title: Text("Show archived"), lead: .icon("lucide-archive")) { _ in }.disabled(true) }
        else { toggle("Show archived", "lucide-archive", \.showArchived) }
    }

    @ViewBuilder private func sort(_ view: WorkspaceView) -> some View {
        choice("Last updated", "lucide-clock-4", \.sort, .updated)
        choice("Created", "lucide-calendar-plus", \.sort, .created)
        choice("Name", "lucide-case-sensitive", \.sort, .name)
        MenuDivider()
        choice(view.sort == .name ? "A to Z" : "Newest first", "lucide-arrow-down", \.reversed, false)
        choice(view.sort == .name ? "Z to A" : "Oldest first", "lucide-arrow-up", \.reversed, true)
        MenuDivider()
        toggle("Needs you on top", "lucide-message-circle-question-mark", \.needsYouOnTop)
    }

    @ViewBuilder private func filter() -> some View {
        submenu(.statuses)
        submenu(.repositories)
        submenu(.pullRequests)
        if store.sharesTeam { submenu(.owners) }
        MenuDivider()
        toggle("Unread only", "lucide-mail", \.unreadOnly)
        toggle("Has unsent draft", "lucide-pencil", \.draftOnly)
    }

    private func repositories(_ view: WorkspaceView) -> some View {
        let organization = organization
        return ForEach(store.filterableRepositories, id: \.self) { repository in
            let on = view.filters(repository, in: organization)
            MenuRow(title: Text(verbatim: repository), checked: on) { _ in
                store.change { $0.filter(repository, !on, in: organization) }
            }
        }
    }

    @ViewBuilder private func group(_ view: WorkspaceView) -> some View {
        ForEach(groupings, id: \.self) { choice($0.title, $0.icon, \.grouping, $0) }
        MenuDivider()
        if view.grouping != .none { submenu(.subgroup) }
        MenuRow(title: Text("Reorder sections"), lead: .icon("lucide-grip-vertical")) { _ in arrange() }
            .disabled(view.grouping == .none)
        toggle("Hide empty groups", "lucide-eye-off", \.hideEmptyGroups)
    }

    @ViewBuilder private func show(_ view: WorkspaceView) -> some View {
        MenuNote(text: "Always shown")
        Group {
            MenuRow(title: Text("Status"), lead: .icon("lucide-circle-dot")) { _ in }
            MenuRow(title: Text("Pull requests"), lead: .icon("lucide-git-pull-request")) { _ in }
            MenuRow(title: Text("Last updated"), lead: .icon("lucide-clock-4")) { _ in }
        }
        .disabled(true)
        MenuDivider()
        // A compact row has no line for it.
        toggle("Project name", "lucide-folder-git-2", \.showProjectName).disabled(view.compact)
    }

    private func submenu(_ page: Page) -> some View {
        MenuRow(title: Text(page.title), lead: .icon(page.icon), opens: true) { row in
            path.append(MenuCard(page: page, row: row))
        }
    }

    // Each sets what it shows, never flips it: a change is made again on the saved copy, which may hold the opposite.

    /// One of several; choosing the one chosen changes nothing.
    private func choice<Value: Equatable>(_ title: LocalizedStringKey, _ icon: String,
                                          _ key: WritableKeyPath<WorkspaceView, Value> & Sendable, _ value: Value) -> some View {
        MenuRow(title: Text(title), lead: .icon(icon), checked: store.homeView[keyPath: key] == value) { _ in
            store.change { $0[keyPath: key] = value }
        }
    }

    private func toggle(_ title: LocalizedStringKey, _ icon: String,
                        _ key: WritableKeyPath<WorkspaceView, Bool> & Sendable) -> some View {
        let on = store.homeView[keyPath: key]
        return MenuRow(title: Text(title), lead: .icon(icon), checked: on) { _ in store.change { $0[keyPath: key] = !on } }
    }

    /// One of a filter's values, of which several can be on.
    private func value<Value: Hashable>(_ title: String, _ key: WritableKeyPath<WorkspaceView, Set<Value>> & Sendable,
                                        _ value: Value) -> some View {
        let on = store.homeView[keyPath: key].contains(value)
        return MenuRow(title: Text(verbatim: title), checked: on) { _ in
            store.change { if on { $0[keyPath: key].remove(value) } else { $0[keyPath: key].insert(value) } }
        }
    }

    @ViewBuilder private func reset(_ page: Page) -> some View {
        let organization = organization, icon = "lucide-rotate-ccw"
        let plain = [.statuses, .repositories, .pullRequests, .owners].contains(page)
        MenuDivider()
        MenuRow(title: Text("Reset"), lead: plain ? nil : .icon(icon), mark: plain ? icon : nil) { _ in
            store.change { $0.reset(page, in: organization) }
        }
        .disabled(!store.homeView.changed(page, in: organization))
    }

    private var organization: String { store.owner.organizationID }
    private var groupings: [WorkspaceGrouping] { WorkspaceGrouping.allCases.filter { $0 != .owner || store.sharesTeam } }
}

private extension WorkspaceView.Menu {
    var title: LocalizedStringKey {
        switch self {
        case .all: "View options"
        case .sort: "Sort"
        case .filter: "Filter"
        case .statuses: "Status"
        case .repositories: "Repository"
        case .pullRequests: "PR state"
        case .owners: "Owner"
        case .group: "Group"
        case .subgroup: "Sub-group"
        case .show: "Show"
        }
    }

    var icon: String {
        switch self {
        case .all, .filter: "lucide-list-filter"
        case .sort: "lucide-arrow-up-down"
        case .statuses: "lucide-circle-dot"
        case .repositories: "lucide-book-marked"
        case .pullRequests: "lucide-git-pull-request"
        case .owners: "lucide-user"
        case .group: "lucide-rows-3"
        case .subgroup: "lucide-layers"
        case .show: "lucide-eye"
        }
    }
}

extension WorkspaceGrouping {
    var title: LocalizedStringKey {
        switch self {
        case .repository: "Repository"
        case .status: "Status"
        case .owner: "Owner"
        case .recency: "Recency"
        case .pullRequest: "PR state"
        case .none: "None"
        }
    }

    var icon: String {
        switch self {
        case .repository: "lucide-book-marked"
        case .status: "lucide-circle-dot"
        case .owner: "lucide-user"
        case .recency: "lucide-calendar-clock"
        case .pullRequest: "lucide-git-pull-request"
        case .none: "lucide-minus"
        }
    }
}
