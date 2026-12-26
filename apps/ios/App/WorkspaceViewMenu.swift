import SwiftUI
import UIKit
import ZerosCore

/// The Mac's View menu as Apple's own menu: the order of Home's rows, which it shows, their groups and what they say, compact
/// rows and archived workspaces, each with a Reset at its end. A choice leaves the menu open, so the list changes behind it
/// while you try several. Saved for the account.
struct WorkspaceViewMenu: View {
    typealias Page = WorkspaceView.Menu
    let store: WorkspaceStore
    /// Opens Home's sections to put them in order.
    let arrange: () -> Void

    private struct Choices: Equatable {
        let view: WorkspaceView
        let repositories: [String]
        let sharesTeam: Bool
    }

    var body: some View {
        StayingMenu(title: String(localized: "View options"), image: "lucide-list-filter",
                    choices: Choices(view: store.homeView, repositories: store.filterableRepositories, sharesTeam: store.sharesTeam),
                    menu: menu)
            .frame(width: 36, height: 36)
    }

    private func menu(_ shown: Choices) -> UIMenu {
        let view = shown.view
        // Grouped by status, Archived is a group of its own.
        let archived = view.grouping == .status ? action("Show archived", "lucide-archive", enabled: false) {}
            : toggle("Show archived", "lucide-archive", \.showArchived, view)
        return menu(.all, view, [
            [sort(view), filter(shown), group(shown), show(view)],
            [toggle("Compact view", "lucide-rows-2", \.compact, view), archived],
        ])
    }

    private func sort(_ view: WorkspaceView) -> UIMenu {
        menu(.sort, view, [
            [choice("Last updated", "lucide-clock-4", \.sort, .updated, view),
             choice("Created", "lucide-calendar-plus", \.sort, .created, view),
             choice("Name", "lucide-case-sensitive", \.sort, .name, view)],
            [choice(view.sort == .name ? "A to Z" : "Newest first", "lucide-arrow-down", \.reversed, false, view),
             choice(view.sort == .name ? "Z to A" : "Oldest first", "lucide-arrow-up", \.reversed, true, view)],
            [toggle("Needs you on top", "lucide-message-circle-question-mark", \.needsYouOnTop, view)],
        ])
    }

    private func filter(_ shown: Choices) -> UIMenu {
        let view = shown.view, organization = store.owner.organizationID
        let repositories = shown.repositories.map { repository in
            let on = view.filters(repository, in: organization)
            return action(verbatim: repository, on: on) { store.change { $0.filter(repository, !on, in: organization) } }
        }
        var filters = [
            menu(.statuses, view, [WorkspaceAgentStatus.allCases.map { value(RowGroupKey.status($0).title, \.statuses, $0, view) }]),
            menu(.repositories, view, [repositories]),
            menu(.pullRequests, view, [([nil, .draft, .open, .merged, .closed] as [PullRequestState?]).map {
                value(RowGroupKey.pullRequest($0).title, \.pullRequests, $0, view)
            }]),
        ]
        if shown.sharesTeam {
            filters.append(menu(.owners, view, [WorkspaceOwner.allCases.map { value(RowGroupKey.owner($0).title, \.owners, $0, view) }]))
        }
        return menu(.filter, view, [filters, [toggle("Unread only", "lucide-mail", \.unreadOnly, view),
                                              toggle("Has unsent draft", "lucide-pencil", \.draftOnly, view)]])
    }

    private func group(_ shown: Choices) -> UIMenu {
        let view = shown.view, groupings = WorkspaceGrouping.allCases.filter { $0 != .owner || shown.sharesTeam }
        var more: [UIMenuElement] = [
            action("Reorder sections", "lucide-grip-vertical", enabled: view.grouping != .none, stays: false, arrange),
            toggle("Hide empty groups", "lucide-eye-off", \.hideEmptyGroups, view),
        ]
        if view.grouping != .none {
            let others = [.none] + groupings.filter { $0 != .none && $0 != view.grouping }
            more.insert(menu(.subgroup, view, [others.map { choice($0.title, $0.icon, \.subgrouping, $0, view) }]), at: 0)
        }
        return menu(.group, view, [groupings.map { choice($0.title, $0.icon, \.grouping, $0, view) }, more])
    }

    private func show(_ view: WorkspaceView) -> UIMenu {
        menu(.show, view, title: "Always shown", [
            [action("Status", "lucide-circle-dot", enabled: false) {},
             action("Pull requests", "lucide-git-pull-request", enabled: false) {},
             action("Last updated", "lucide-clock-4", enabled: false) {}],
            // A compact row has no line for it.
            [toggle("Project name", "lucide-folder-git-2", \.showProjectName, view, enabled: !view.compact)],
        ])
    }

    /// Its sections, `title` over the first, and what puts its choices back.
    private func menu(_ page: Page, _ view: WorkspaceView, title: String.LocalizationValue? = nil,
                      _ sections: [[UIMenuElement]]) -> UIMenu {
        let organization = store.owner.organizationID
        let reset = action("Reset", "lucide-rotate-ccw", enabled: view.changed(page, in: organization)) {
            store.change { $0.reset(page, in: organization) }
        }
        let children = (sections + [[reset]]).enumerated().map { index, rows in
            UIMenu(title: index == 0 ? title.map { String(localized: $0) } ?? "" : "", identifier: .init("\(page)-\(index)"),
                   options: .displayInline, children: rows)
        }
        return UIMenu(title: page == .all ? "" : String(localized: page.title), image: page == .all ? nil : UIImage(named: page.icon),
                      identifier: .init("\(page)"), children: children)
    }

    // Each sets what it shows, never flips it: a change is made again on the saved copy, which may hold the opposite.

    /// One of several; choosing the one chosen changes nothing.
    private func choice<Value: Equatable>(_ title: String.LocalizationValue, _ icon: String,
                                          _ key: WritableKeyPath<WorkspaceView, Value>, _ value: Value,
                                          _ view: WorkspaceView) -> UIAction {
        action(title, icon, on: view[keyPath: key] == value) { store.change { $0[keyPath: key] = value } }
    }

    private func toggle(_ title: String.LocalizationValue, _ icon: String, _ key: WritableKeyPath<WorkspaceView, Bool>,
                        _ view: WorkspaceView, enabled: Bool = true) -> UIAction {
        let on = view[keyPath: key]
        return action(title, icon, on: on, enabled: enabled) { store.change { $0[keyPath: key] = !on } }
    }

    /// One of a filter's values, of which several can be on.
    private func value<Value: Hashable>(_ title: String, _ key: WritableKeyPath<WorkspaceView, Set<Value>>, _ value: Value,
                                        _ view: WorkspaceView) -> UIAction {
        let on = view[keyPath: key].contains(value)
        return action(verbatim: title, on: on) {
            store.change { if on { $0[keyPath: key].remove(value) } else { $0[keyPath: key].insert(value) } }
        }
    }

    private func action(_ title: String.LocalizationValue, _ icon: String, on: Bool = false, enabled: Bool = true,
                        stays: Bool = true, _ choose: @escaping () -> Void) -> UIAction {
        action(verbatim: String(localized: title), icon, on: on, enabled: enabled, stays: stays, choose)
    }

    private func action(verbatim title: String, _ icon: String? = nil, on: Bool, enabled: Bool = true, stays: Bool = true,
                        _ choose: @escaping () -> Void) -> UIAction {
        var attributes: UIMenuElement.Attributes = stays ? .keepsMenuPresented : []
        if !enabled { attributes.insert(.disabled) }
        return UIAction(title: title, image: icon.flatMap { UIImage(named: $0) }, attributes: attributes,
                        state: on ? .on : .off) { _ in choose() }
    }
}

private extension WorkspaceView.Menu {
    var title: String.LocalizationValue {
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

private extension WorkspaceGrouping {
    var title: String.LocalizationValue {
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
