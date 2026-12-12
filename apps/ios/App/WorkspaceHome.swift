import SwiftUI
import ZerosCore

/// Home is the Mac sidebar as a page: its statuses, repositories and archived list, from the same server data.
struct WorkspaceHome: View {
    let session: SessionStore
    let scope: OrganizationStores
    /// The cards share one list row, where navigation links would all fire on one tap, so they push directly.
    let open: (Route) -> Void
    @State private var accountSheet = false
    @State private var query = ""
    #if DEBUG
    @State private var diagnosticsSheet = false
    #endif

    var body: some View {
        let store = scope.workspaces
        let active = store.documents(store.activeFilter)
        List {
            if !query.isEmpty {
                let found = active.filter { $0.matches(query) }
                ForEach(found, id: \.id) { row in WorkspaceRowLink(scope: scope, row: row) }
                if found.isEmpty { ContentUnavailableView.search(text: query) }
            } else if active.isEmpty, let page = store.page(store.activeFilter) {
                if page.failed {
                    ContentUnavailableView {
                        Label("Couldn’t load workspaces", systemImage: "exclamationmark.circle")
                    } description: {
                        Text("Your work isn’t affected.")
                    } actions: {
                        Button("Try again") { Task { await store.load() } }.buttonStyle(.glass)
                    }
                } else if page.value == nil {
                    ProgressView("Loading workspaces").frame(maxWidth: .infinity)
                } else if page.value?.nextCursor == nil {
                    ContentUnavailableView("No workspaces yet", systemImage: "square.stack",
                                           description: Text("Workspaces you start appear here."))
                } else {
                    loadMore(store)
                }
                if store.page(store.activeFilter)?.value != nil { archivedRow(store) }
            } else {
                Section { smartLists(active.map(store.status(of:))) }
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
                Section {
                    ForEach(store.repositoryGroups(), id: \.repository) { group in
                        NavigationLink(value: Route.list(scope.key, .repository(group.repository))) {
                            HStack(spacing: 12) {
                                RepositoryLogo(repository: group.repository)
                                Text(group.repository.repositoryName)
                                Spacer()
                                Text(group.rows.count.formatted())
                            }
                        }
                        .accessibilityIdentifier("repository-" + group.repository)
                    }
                    if store.page(store.activeFilter)?.value?.nextCursor != nil { loadMore(store) }
                } header: {
                    Text("Repositories")
                } footer: {
                    if store.isPersonal { Text("From the latest 200 workspaces, including archived.") }
                }
                archivedRow(store)
            }
        }
        .searchable(text: $query, prompt: "Agents and workspaces")
        .refreshable { await store.load() }
        .navigationTitle("Home")
        .toolbar {
            ToolbarItem(placement: .topBarLeading) { organizationMenu }
            ToolbarItem(placement: .topBarTrailing) { WorkspaceViewMenu(store: store) }
        }
        #if DEBUG
        .safeAreaInset(edge: .bottom, alignment: .trailing) {
            NavigationLink(value: Route.newWorkspace(scope.key)) {
                Image(systemName: "plus").font(.title2).frame(minWidth: 44, minHeight: 44)
            }
            .buttonStyle(.borderedProminent)
            .buttonBorderShape(.circle)
            .accessibilityLabel("New Workspace")
            .padding(.horizontal)
        }
        #endif
        .sheet(isPresented: $accountSheet) {
            if let native = session.native { NativeAccountView(account: native) }
        }
        #if DEBUG
        .sheet(isPresented: $diagnosticsSheet) {
            let counts = session.native?.auth?.diagnostics.screenCounts ?? [:]
            NavigationStack {
                List(counts.keys.sorted(), id: \.self) { screen in
                    LabeledContent(screen, value: counts[screen, default: 0].formatted())
                }
                .navigationTitle("Requests by screen")
            }
        }
        #endif
    }

    private func smartLists(_ statuses: [WorkspaceAgentStatus]) -> some View {
        Grid(horizontalSpacing: 8, verticalSpacing: 8) {
            GridRow {
                SmartListCard(owner: scope.key, open: open, list: .all, count: WorkspaceSmartList.all.count(statuses))
                SmartListCard(owner: scope.key, open: open, list: .needsYou, count: WorkspaceSmartList.needsYou.count(statuses))
            }
            GridRow {
                SmartListCard(owner: scope.key, open: open, list: .working, count: WorkspaceSmartList.working.count(statuses))
                SmartListCard(owner: scope.key, open: open, list: .idle, count: WorkspaceSmartList.idle.count(statuses))
            }
        }
        .padding(.vertical, 4)
    }

    private func archivedRow(_ store: WorkspaceStore) -> some View {
        Section {
            NavigationLink(value: Route.list(scope.key, .archived)) {
                HStack(spacing: 12) {
                    Image(systemName: "archivebox").frame(minWidth: 22)
                    Text("Archived")
                    Spacer()
                    if let count = store.archivedCount { Text(count.formatted()) }
                }
            }
            .accessibilityIdentifier("archived-list")
        }
    }

    private func loadMore(_ store: WorkspaceStore) -> some View {
        Button("Load more") { Task { await store.load(next: true) } }
            .buttonStyle(.bordered)
            .tint(Color(uiColor: .label))
    }

    private var organizationMenu: some View {
        let current = session.organizations.first(where: { $0.id == scope.key.organizationID })?.name ?? ""
        return Menu {
            Section("Organization") {
                ForEach(session.organizations, id: \.id) { org in
                    Button { session.select(org.id) } label: {
                        if org.id == scope.key.organizationID { Label(org.name, systemImage: "checkmark") }
                        else { Text(org.name) }
                    }
                }
            }
            if session.native != nil {
                Button("Account", systemImage: "gearshape") { accountSheet = true }
                #if DEBUG
                Button("Request counts") { diagnosticsSheet = true }
                #endif
            }
        } label: {
            Label(current, systemImage: "person.crop.circle")
        }
        .accessibilityLabel("Organization")
        .accessibilityValue(current)
    }
}

private struct SmartListCard: View {
    let owner: OrganizationKey
    let open: (Route) -> Void
    let list: WorkspaceSmartList
    let count: Int

    var body: some View {
        Button { open(Route.list(owner, .status(list))) } label: {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    list.icon(active: count > 0)
                    Spacer()
                    Text(count.formatted()).font(.title3.weight(.semibold))
                }
                Text(list.title).font(.subheadline)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(.fill.tertiary, in: .rect(cornerRadius: 20))
            .contentShape(.rect(cornerRadius: 20))
        }
        .buttonStyle(.borderless)
        .tint(.primary)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isButton)
        .accessibilityLabel(list.title)
        .accessibilityValue(count.formatted())
        .accessibilityIdentifier("list-" + list.rawValue)
    }
}

/// The View menu, as on the Mac: how lists group and sort, and whose workspaces they show.
struct WorkspaceViewMenu: View {
    @Bindable var store: WorkspaceStore

    var body: some View {
        Menu {
            Picker("Group by", selection: $store.grouping) {
                Label("Repository", systemImage: "folder").tag(WorkspaceGrouping.repository)
                Label("Status", systemImage: "circle.dotted").tag(WorkspaceGrouping.status)
                Label("Last updated", systemImage: "clock").tag(WorkspaceGrouping.none)
            }
            Picker("Sort by", selection: $store.sort) {
                Text("Recent activity").tag(WorkspaceSort.activity)
                Text("Date created").tag(WorkspaceSort.creation)
            }
            if !store.isPersonal { Toggle("Mine only", isOn: $store.filter.mine) }
        } label: {
            Label("View options", systemImage: "line.3.horizontal.decrease")
        }
    }
}

extension WorkspaceSmartList {
    var title: LocalizedStringKey {
        switch self {
        case .all: "All agents"
        case .needsYou: "Needs you"
        case .working: "Working"
        case .idle: "Idle"
        }
    }

    var emptyTitle: LocalizedStringKey {
        switch self {
        case .all: "No workspaces yet"
        case .needsYou: "All caught up"
        case .working: "No agents working"
        case .idle: "Nothing idle"
        }
    }

    @ViewBuilder func icon(active: Bool) -> some View {
        switch self {
        case .all: Image(systemName: "square.stack")
        case .needsYou: StatusDot(color: .orange)
        case .working:
            if active { RunStream() } else { StatusDot(color: Color(uiColor: .systemGray3)) }
        case .idle: StatusDot(color: Color(uiColor: .systemGray3))
        }
    }
}

extension String {
    /// "owner/name" shows as "name", like the Mac sidebar's repository groups.
    var repositoryName: String { split(separator: "/").last.map(String.init) ?? self }
}

extension CloudWorkspaceDocument {
    func matches(_ query: String) -> Bool {
        [title ?? name, name, repository, branch].contains { $0.localizedStandardContains(query) }
    }
}
