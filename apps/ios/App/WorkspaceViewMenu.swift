import SwiftUI
import ZerosCore

/// The Mac's View menu: the order of Home's rows, which it shows, their groups and what they say, compact rows and archived
/// workspaces, each with a Reset at its end. A choice leaves the menu open, so the list changes behind it while you try
/// several. Saved for the account.
struct WorkspaceViewMenu: View {
    let store: WorkspaceStore
    /// Opens Home's sections to put them in order.
    let arrange: () -> Void

    var body: some View {
        let view = store.view
        Menu {
            Section {
                submenu("Sort", "lucide-arrow-up-down") { sort(view) }
                submenu("Filter", "lucide-list-filter") { filter() }
                submenu("Group", "lucide-rows-3") { group(view) }
                submenu("Show", "lucide-eye") { show(view) }
            }
            Section {
                toggle("Compact view", "lucide-rows-2", \.compact)
                // Grouped by status, Archived is a group of its own.
                toggle("Show archived", "lucide-archive", \.showArchived).disabled(view.grouping == .status)
            }
            reset(.all)
        } label: {
            Label { Text("View options") } icon: { Image("lucide-list-filter") }
        }
        .menuOrder(.fixed)
        .menuActionDismissBehavior(.disabled)
    }

    @ViewBuilder private func sort(_ view: WorkspaceView) -> some View {
        Section {
            choice("Last updated", "lucide-clock-4", \.sort, .updated)
            choice("Created", "lucide-calendar-plus", \.sort, .created)
            choice("Name", "lucide-case-sensitive", \.sort, .name)
        }
        Section {
            choice(view.sort == .name ? "A to Z" : "Newest first", "lucide-arrow-down", \.reversed, false)
            choice(view.sort == .name ? "Z to A" : "Oldest first", "lucide-arrow-up", \.reversed, true)
        }
        Section { toggle("Needs you on top", "lucide-message-circle-question-mark", \.needsYouOnTop) }
        reset(.sort)
    }

    @ViewBuilder private func filter() -> some View {
        Section {
            submenu("Status", "lucide-circle-dot") {
                Section {
                    ForEach(WorkspaceAgentStatus.allCases, id: \.self) { value(RowGroupKey.status($0).title, \.statuses, $0) }
                }
                reset(.statuses)
            }
            submenu("Repository", "lucide-book-marked") {
                Section {
                    ForEach(store.filterableRepositories, id: \.self) { repository in
                        Toggle(isOn: Binding(get: { store.view.filters(repository, in: organization) },
                                             set: { on in store.change { $0.filter(repository, on, in: organization) } })) {
                            Text(verbatim: repository)
                        }
                    }
                }
                reset(.repositories)
            }
            submenu("PR state", "lucide-git-pull-request") {
                Section {
                    ForEach([nil, .draft, .open, .merged, .closed] as [PullRequestState?], id: \.self) {
                        value(RowGroupKey.pullRequest($0).title, \.pullRequests, $0)
                    }
                }
                reset(.pullRequests)
            }
        }
        reset(.filter)
    }

    @ViewBuilder private func group(_ view: WorkspaceView) -> some View {
        Section {
            ForEach(WorkspaceGrouping.allCases, id: \.self) { choice($0.title, $0.icon, \.grouping, $0) }
        }
        Section {
            if view.grouping != .none { submenu("Sub-group", "lucide-layers") { subgroup(view) } }
            Button(action: arrange) { Label("Reorder sections", image: "lucide-grip-vertical") }
                .menuActionDismissBehavior(.enabled)
                .disabled(view.grouping == .none)
            toggle("Hide empty groups", "lucide-eye-off", \.hideEmptyGroups)
        }
        reset(.group)
    }

    @ViewBuilder private func subgroup(_ view: WorkspaceView) -> some View {
        Section {
            ForEach([.none] + WorkspaceGrouping.allCases.filter { $0 != .none && $0 != view.grouping }, id: \.self) {
                choice($0.title, $0.icon, \.subgrouping, $0)
            }
        }
        reset(.subgroup)
    }

    @ViewBuilder private func show(_ view: WorkspaceView) -> some View {
        Section("Always shown") {
            Group {
                Button {} label: { Label("Status", image: "lucide-circle-dot") }
                Button {} label: { Label("Pull requests", image: "lucide-git-pull-request") }
                Button {} label: { Label("Last updated", image: "lucide-clock-4") }
            }
            .disabled(true)
        }
        // A compact row has no line for it.
        Section { toggle("Project name", "lucide-folder-git-2", \.showProjectName).disabled(view.compact) }
        reset(.show)
    }

    private func submenu(_ title: LocalizedStringKey, _ icon: String, @ViewBuilder _ content: () -> some View) -> some View {
        Menu(content: content) { Label(title, image: icon) }
    }

    /// One of several, with a tick on the one chosen; choosing it again changes nothing.
    private func choice<Value: Equatable>(_ title: LocalizedStringKey, _ icon: String,
                                          _ key: WritableKeyPath<WorkspaceView, Value> & Sendable, _ value: Value) -> some View {
        Toggle(isOn: Binding(get: { store.view[keyPath: key] == value },
                             set: { picked in if picked { store.change { $0[keyPath: key] = value } } })) {
            Label(title, image: icon)
        }
    }

    private func toggle(_ title: LocalizedStringKey, _ icon: String,
                        _ key: WritableKeyPath<WorkspaceView, Bool> & Sendable) -> some View {
        Toggle(isOn: Binding(get: { store.view[keyPath: key] }, set: { value in store.change { $0[keyPath: key] = value } })) {
            Label(title, image: icon)
        }
    }

    /// One of a filter's values, of which several can be on.
    private func value<Value: Hashable>(_ title: String, _ key: WritableKeyPath<WorkspaceView, Set<Value>> & Sendable,
                                        _ value: Value) -> some View {
        Toggle(isOn: Binding(get: { store.view[keyPath: key].contains(value) }, set: { on in
            store.change { if on { $0[keyPath: key].insert(value) } else { $0[keyPath: key].remove(value) } }
        })) { Text(verbatim: title) }
    }

    private func reset(_ menu: WorkspaceView.Menu) -> some View {
        let organization = organization
        return Section {
            Button { store.change { $0.reset(menu, in: organization) } } label: { Label("Reset", image: "lucide-rotate-ccw") }
                .disabled(!store.view.changed(menu, in: organization))
        }
    }

    private var organization: String { store.owner.organizationID }
}

extension WorkspaceGrouping {
    var title: LocalizedStringKey {
        switch self {
        case .repository: "Repository"
        case .status: "Status"
        case .recency: "Recency"
        case .pullRequest: "PR state"
        case .none: "None"
        }
    }

    var icon: String {
        switch self {
        case .repository: "lucide-book-marked"
        case .status: "lucide-circle-dot"
        case .recency: "lucide-calendar-clock"
        case .pullRequest: "lucide-git-pull-request"
        case .none: "lucide-minus"
        }
    }
}
