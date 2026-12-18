import SwiftUI
import ZerosCore

/// Home is the Mac sidebar as a page: its statuses, repositories and archived list, from the same server data.
struct WorkspaceHome: View {
    let session: SessionStore
    let scope: OrganizationStores
    /// The cards share one list row, where navigation links would all fire on one tap, so they push directly.
    let open: (Route) -> Void
    /// Opens the new workspace composer, a sheet over Home as on the board.
    var newWorkspace: () -> Void = {}
    /// Opens the same sheet listening, from the composer's mic.
    var dictate: () -> Void = {}
    @ScaledMetric(relativeTo: .subheadline) private var avatarSide = 32.0
    @State private var settingsOpen = false
    @State private var searching = false
    #if DEBUG
    @State private var diagnosticsSheet = false
    #endif

    var body: some View {
        let store = scope.workspaces
        let active = store.documents(store.activeFilter)
        let cloud = session.organizations.first { $0.id == scope.key.organizationID }?.workspaceCapabilities.cloud ?? true
        List {
            if active.isEmpty, let page = store.page(store.activeFilter) {
                if page.failed {
                    WorkspacesUnavailable(online: scope.chats.online) { await store.load() }
                } else if page.value == nil {
                    ProgressView("Loading workspaces").frame(maxWidth: .infinity)
                } else if page.value?.nextCursor == nil {
                    if cloud {
                        ContentUnavailableView("No workspaces yet", systemImage: "square.stack",
                                               description: Text("Workspaces you start appear here."))
                    } else {
                        CloudOff(personal: store.isPersonal)
                    }
                }
                // Without cloud there is nothing to unarchive into, so the row appears only when it holds something.
                if store.page(store.activeFilter)?.value != nil, cloud || (store.archivedCount ?? 0) > 0 { archivedRow(store) }
            } else {
                Section { smartLists(active.map(store.status(of:))) }
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                Section {
                    ForEach(store.repositoryGroups(), id: \.repository) { group in
                        NavigationLink(value: Route.list(scope.key, .repository(group.repository))) {
                            HStack(spacing: 12) {
                                RepositoryLogo(repository: group.repository)
                                Text(group.repository.repositoryName).foregroundStyle(ZerosColor.ink)
                                Spacer()
                                Text(group.rows.count.formatted()).font(.subheadline).foregroundStyle(ZerosColor.secondary)
                            }
                        }
                        .accessibilityIdentifier("repository-" + group.repository)
                    }
                    .listRowBackground(ZerosColor.canvas)
                } header: {
                    Text("Repositories").font(.subheadline).foregroundStyle(ZerosColor.secondary).textCase(nil)
                } footer: {
                    if store.isPersonal {
                        Text("From the latest 200 workspaces, including archived.").foregroundStyle(ZerosColor.secondary)
                    }
                }
                archivedRow(store)
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(ZerosColor.canvas)
        .tint(ZerosColor.ink)
        .refreshable { await store.load() }
        .safeAreaInset(edge: .top) {
            if let notice = StaleNotice.of(store.page(store.activeFilter), online: scope.chats.online) {
                StaleBanner(notice: notice) { await store.load() }
            }
        }
        .navigationTitle("Home")
        .toolbar {
            ToolbarItem(placement: .topBarLeading) { organizationMenu }
            ToolbarItem(placement: .topBarTrailing) { WorkspaceViewMenu(store: store) }
            ToolbarSpacer(.fixed, placement: .topBarTrailing)
            // As on the board: search is a circle beside the View menu that opens a search sheet.
            ToolbarItem(placement: .topBarTrailing) {
                Button { searching = true } label: { Label("Search", image: "lucide-search") }
            }
        }
        .safeAreaInset(edge: .bottom) {
            // The server refuses a cloud workspace where cloud is off, so there is nothing to start here.
            if cloud { HomeComposer(action: newWorkspace, dictate: dictate) }
        }
        // Pushed, as on the Settings board: it opens with a back button, not as a sheet.
        .navigationDestination(isPresented: $settingsOpen) { SettingsView(session: session) }
        .sheet(isPresented: $searching) {
            WorkspaceSearch(scope: scope, rows: active) { row in
                searching = false
                open(.workspace(scope.key.workspace(row.id)))
            }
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
        let columns = Array(repeating: GridItem(.flexible(), spacing: 8, alignment: .top), count: 2)
        return LazyVGrid(columns: columns, spacing: 8) {
            ForEach(WorkspaceSmartList.allCases, id: \.self) { list in
                SmartListCard(owner: scope.key, open: open, list: list, count: list.count(statuses))
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 4)
    }

    private func archivedRow(_ store: WorkspaceStore) -> some View {
        Section {
            NavigationLink(value: Route.list(scope.key, .archived)) {
                HStack(spacing: 12) {
                    Image("lucide-archive").foregroundStyle(ZerosColor.secondary).frame(width: 20)
                    Text("Archived").foregroundStyle(ZerosColor.ink)
                    Spacer()
                    if let count = store.archivedCount {
                        Text(count.formatted()).font(.subheadline).foregroundStyle(ZerosColor.secondary)
                    }
                }
            }
            .accessibilityIdentifier("archived-list")
        }
        .listRowBackground(ZerosColor.canvas)
    }


    private var organizationMenu: some View {
        let current = session.organizations.first(where: { $0.id == scope.key.organizationID })?.name ?? ""
        return Menu {
            // As on the board: each organization with its letter tile, and a tick on the current one.
            Picker("Organization", selection: Binding(get: { scope.key.organizationID }, set: { session.select($0) })) {
                ForEach(session.organizations, id: \.id) { org in
                    Label { Text(verbatim: org.name) } icon: {
                        Image(systemName: Self.avatarSymbol(org.name)).symbolRenderingMode(.palette)
                            .foregroundStyle(Color("violet-text"), Color("violet-bg"))
                    }
                    .tag(org.id)
                }
            }
            .pickerStyle(.inline)
            Button("Settings", systemImage: "gearshape") { settingsOpen = true }
            #if DEBUG
            if session.native != nil { Button("Request counts") { diagnosticsSheet = true } }
            #endif
        } label: {
            // The board's violet letter avatar, drawn as the system's letter-in-a-circle symbol: a bar item caps
            // text size, so a Text letter here fails the Dynamic Type audit, and an image scales with avatarSide.
            Image(systemName: Self.avatarSymbol(current))
                .symbolRenderingMode(.palette)
                .foregroundStyle(Color("violet-text"), Color("violet-bg"))
                .font(.system(size: avatarSide))
                .frame(minWidth: 44, minHeight: 44)
        }
        .accessibilityLabel("Organization")
        .accessibilityValue(current)
    }
}

extension WorkspaceHome {
    /// "e.circle.fill" for "Example"; a person when the name doesn't start with a Latin letter.
    static func avatarSymbol(_ name: String) -> String {
        guard let first = name.first?.lowercased(), first.count == 1,
              let scalar = first.unicodeScalars.first, ("a"..."z").contains(Character(scalar)) else {
            return "person.crop.circle.fill"
        }
        return first + ".circle.fill"
    }
}

/// Home's composer, as on the board: a glass bar with +, "Plan, ask, build…" and the mic. The bar opens the new
/// workspace sheet; the mic opens it listening.
struct HomeComposer: View {
    let action: () -> Void
    var dictate: (() -> Void)? = nil

    var body: some View {
        HStack(spacing: 0) {
            Button(action: action) {
                HStack(spacing: 10) {
                    Image("lucide-plus").font(.body).foregroundStyle(ZerosColor.secondary)
                        .frame(width: 32, height: 32)
                        .glassEffect(.regular.interactive(), in: .circle)
                    Text("Plan, ask, build…").foregroundStyle(ZerosColor.secondary)
                    Spacer(minLength: 0)
                }
                .padding(.leading, 6)
                .frame(minHeight: 44)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("New Workspace")
            if let dictate {
                Button(action: dictate) {
                    Image("lucide-mic").font(.body.weight(.medium)).foregroundStyle(ZerosColor.ink)
                        .accessibilityHidden(true)
                        .frame(width: 32, height: 32)
                }
                .buttonStyle(.glass).buttonBorderShape(.circle)
                .padding(.trailing, 6)
                .accessibilityLabel("Dictate a new workspace").accessibilityIdentifier("home-voice")
            }
        }
        .padding(.vertical, 2)
        .glassEffect(.regular, in: .capsule)
        .padding(.horizontal, 16).padding(.bottom, 8)
    }
}

/// The board's search sheet: a field that is focused at once, repository scopes, and the loaded rows, so it works offline.
private struct WorkspaceSearch: View {
    let scope: OrganizationStores
    let rows: [CloudWorkspaceDocument]
    let pick: (CloudWorkspaceDocument) -> Void
    @State private var query = ""
    @State private var repository: String?
    @FocusState private var focused: Bool
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let repositories = scope.workspaces.repositoryGroups().map(\.repository)
        let found = rows.filter { row in
            (repository == nil || row.repository == repository) && (query.isEmpty || row.matches(query))
        }
        NavigationStack {
            List {
                ForEach(found, id: \.id) { row in
                    WorkspaceRowLink(scope: scope, row: row) { pick(row) }
                }
                .listRowBackground(Color.clear)
            }
            .listStyle(.plain)
            .overlay {
                if found.isEmpty, !query.isEmpty { ContentUnavailableView.search(text: query) }
            }
            .navigationTitle("Search")
            .navigationBarTitleDisplayMode(.inline)
            .safeAreaInset(edge: .top, spacing: 0) {
                if !repositories.isEmpty {
                    RepositoryChips(repositories: repositories, chosen: repository) { repository = $0 }
                        .padding(.horizontal, 12)
                }
            }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Agents and workspaces")
            // The board keeps "Search" and its close button above the field while you type.
            .searchPresentationToolbarBehavior(.avoidHidingContent)
            .searchFocused($focused)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Close", systemImage: "xmark") { dismiss() }.labelStyle(.iconOnly)
                }
            }
            .onAppear { focused = true }
        }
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
                    Text(count.formatted()).font(.title3.weight(.semibold)).foregroundStyle(ZerosColor.ink)
                }
                Text(list.title).font(.subheadline).foregroundStyle(ZerosColor.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ZerosColor.surface, in: .rect(cornerRadius: 16))
            .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(Color("border2")) }
            .contentShape(.rect(cornerRadius: 16))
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
            Label { Text("View options") } icon: { Image("lucide-list-filter") }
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
        case .all: DomainGlyph.workspaces.image.foregroundStyle(ZerosColor.secondary).frame(width: 20, height: 20)
        case .needsYou: StatusDot(color: active ? Color("orange-text") : ZerosColor.quiet)
        case .working:
            if active { RunStream() } else { StatusDot(color: ZerosColor.quiet) }
        case .idle: StatusDot(color: ZerosColor.quiet)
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

/// iOS works only in cloud workspaces, so an organization without them gets its own explanation instead of an empty list.
private struct CloudOff: View {
    let personal: Bool

    // Plain wrapping text: ContentUnavailableView in a list row clipped its title in the accessibility audit.
    var body: some View {
        VStack(spacing: 8) {
            Image(systemName: "cloud").font(.largeTitle).accessibilityHidden(true)
            Text("Cloud workspaces are off").font(.headline).accessibilityIdentifier("cloud-off")
            Text(personal ? "Personal doesn’t include cloud workspaces. Workspaces on your Mac stay there."
                          : "An owner of this organization can turn them on.")
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 24)
    }
}
