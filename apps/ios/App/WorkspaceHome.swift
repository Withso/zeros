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
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var settingsOpen = false
    @State private var searching = false
    #if DEBUG
    @State private var diagnosticsSheet = false
    #endif

    var body: some View {
        let store = scope.workspaces
        let active = store.documents(store.activeFilter)
        let cloud = session.organizations.first { $0.id == scope.key.organizationID }?.workspaceCapabilities.cloud ?? true
        let page = store.page(store.activeFilter)
        // The active list was read to its end and holds nothing.
        let none = active.isEmpty && page?.value != nil && page?.value?.nextCursor == nil
        // Nothing to show: an empty first page, or a failed read with nothing saved. The View menu has nothing to
        // arrange then, as on the board.
        let empty = active.isEmpty && (page?.failed == true || none)
        // With nothing active, Home says there are no workspaces only once it knows the archived list too: unknown is
        // never shown as none. A personal organization's one list holds its archived workspaces.
        let archivedReading = none && store.archivedCount == nil && !store.archivedUnreadable
        List {
            if active.isEmpty {
                if (page?.value == nil && page?.failed != true) || archivedReading {
                    HomeLoading(wide: typeSize.isAccessibilitySize)
                }
                // Archived workspaces stay reachable while nothing else is left.
                if archivedShown(store) { archivedRow(store) }
            } else {
                Section { smartLists(store) }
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
                                    .accessibilityHidden(true)
                            }
                        }
                        // As on the Accessibility board: "Zeros-Internal, 6 workspaces".
                        .accessibilityValue(Text("^[\(group.rows.count) workspace](inflect: true)"))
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
        .overlay {
            if active.isEmpty, let page {
                if page.failed {
                    // Both lists, so a launch where neither loaded needs one Try again.
                    WorkspacesUnavailable(online: scope.chats.online) { await store.openHome(refresh: true) }
                } else if none, store.archivedUnreadable {
                    WorkspacesUnavailable(online: scope.chats.online) { await store.load(filter: store.archivedFilter) }
                } else if none, store.archivedCount != nil {
                    if !cloud {
                        // Words only: over the Archived row they let taps through to it, at any text size.
                        CloudOff(personal: store.isPersonal).allowsHitTesting(!archivedShown(store))
                    } else if !archivedShown(store) {
                        // Only with none archived either: with some, the Archived row is what Home holds.
                        ContentUnavailableView {
                            Label { Text("No workspaces yet") } icon: { DomainGlyph.workspaces.image }
                        } description: {
                            Text("Describe a task below to start one.")
                        }
                    }
                }
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(ZerosColor.canvas)
        .tint(ZerosColor.ink)
        // Home's Archived row counts too, so a pull reads it again with the list.
        .refreshable { await store.openHome(refresh: true) }
        .safeAreaInset(edge: .top) {
            if let notice = StaleNotice.of(store.page(store.activeFilter), online: scope.chats.online) {
                StaleBanner(notice: notice, chats: scope.chats) { await store.load() }
            }
        }
        .navigationTitle("Home")
        .toolbar {
            ToolbarItem(placement: .topBarLeading) { organizationMenu }
            if !empty {
                ToolbarItem(placement: .topBarTrailing) { WorkspaceViewMenu(store: store) }
                ToolbarSpacer(.fixed, placement: .topBarTrailing)
            }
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

    /// Two columns of cards; at the accessibility text sizes one column of wide cards, as on the Accessibility board.
    private func smartLists(_ store: WorkspaceStore) -> some View {
        let wide = typeSize.isAccessibilitySize
        let columns = Array(repeating: GridItem(.flexible(), spacing: 8, alignment: .top), count: wide ? 1 : 2)
        return LazyVGrid(columns: columns, spacing: 8) {
            ForEach(WorkspaceSmartList.allCases, id: \.self) { list in
                SmartListCard(owner: scope.key, open: open, list: list, count: store.rows(in: list).count, wide: wide)
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 4)
    }

    /// With nothing active, the Archived row shows only while there are archived workspaces.
    private func archivedShown(_ store: WorkspaceStore) -> Bool {
        (store.archivedCount ?? 0) > 0 || store.archivedCountIsPartial
    }

    private func archivedRow(_ store: WorkspaceStore) -> some View {
        Section {
            NavigationLink(value: Route.list(scope.key, .archived)) {
                HStack(spacing: 12) {
                    Image("lucide-archive").foregroundStyle(ZerosColor.secondary).frame(width: 20)
                    Text("Archived").foregroundStyle(ZerosColor.ink)
                    Spacer()
                    // Only the archived list's first page is read here: more pages make the count a floor, and an
                    // empty first page with more to come says nothing yet.
                    if let count = store.archivedCount, count > 0 || !store.archivedCountIsPartial {
                        Text(verbatim: count.formatted() + (store.archivedCountIsPartial ? "+" : ""))
                            .font(.subheadline).foregroundStyle(ZerosColor.secondary)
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
        // As on the Accessibility board: "Account and organization, Zeros".
        .accessibilityLabel("Account and organization")
        .accessibilityValue(current)
        .accessibilityIdentifier("Organization")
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
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        // At the accessibility text sizes the mic folds into the + menu, so the bar still fits (Accessibility board).
        let folded = typeSize.isAccessibilitySize && dictate != nil
        HStack(spacing: 0) {
            if folded, let dictate {
                Menu {
                    Button(action: action) { Label("New Workspace", image: "lucide-square-pen") }
                    Button(action: dictate) { Label("Dictate a new workspace", image: "lucide-mic") }
                } label: {
                    plus
                }
                .padding(.leading, 6)
                .accessibilityLabel("More ways to start")
                .accessibilityIdentifier("home-plus-menu")
            }
            Button(action: action) {
                HStack(spacing: 10) {
                    if !folded { plus }
                    // Shorter at the accessibility sizes, as on the Accessibility board, so it stays one line.
                    let prompt: LocalizedStringKey = typeSize.isAccessibilitySize ? "Plan, ask…" : "Plan, ask, build…"
                    Text(prompt).foregroundStyle(ZerosColor.secondary)
                    Spacer(minLength: 0)
                }
                .padding(.leading, folded ? 10 : 6)
                .frame(minHeight: 44)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("New Workspace")
            if !folded, let dictate {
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

    private var plus: some View {
        Image("lucide-plus").font(.body).foregroundStyle(ZerosColor.secondary)
            .frame(width: 32, height: 32)
            .glassEffect(.regular.interactive(), in: .circle)
    }
}

/// Home's first read, as on the board: the cards and rows in place, their shapes pulsing gently.
private struct HomeLoading: View {
    let wide: Bool

    var body: some View {
        Section {
            let columns = Array(repeating: GridItem(.flexible(), spacing: 8, alignment: .top), count: wide ? 1 : 2)
            LazyVGrid(columns: columns, spacing: 8) {
                ForEach(0..<4, id: \.self) { _ in
                    VStack(alignment: .leading, spacing: 18) {
                        PlaceholderShape().frame(width: 20, height: 20)
                        PlaceholderShape().frame(width: 80, height: 10)
                    }
                    .padding(.horizontal, 14).padding(.vertical, 14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(ZerosColor.surface, in: .rect(cornerRadius: 16))
                    .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(Color("border2")) }
                }
            }
            .padding(.horizontal, 16).padding(.vertical, 4)
            // One stop for VoiceOver says what is happening; the shapes are hidden from it.
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Loading workspaces")
        }
        .listRowInsets(EdgeInsets())
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
        Section {
            LoadingRows(count: 3, spoken: false)
        } header: {
            Text("Repositories").font(.subheadline).foregroundStyle(ZerosColor.secondary).textCase(nil)
        }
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
    /// One card per line at the accessibility text sizes: icon, name and count on one row.
    var wide = false

    var body: some View {
        Button { open(Route.list(owner, .status(list))) } label: {
            Group {
                if wide {
                    HStack(spacing: 12) {
                        list.icon(active: count > 0)
                        Text(list.title).foregroundStyle(ZerosColor.ink)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 8)
                        Text(count.formatted()).foregroundStyle(ZerosColor.secondary)
                    }
                } else {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            list.icon(active: count > 0)
                            Spacer()
                            Text(count.formatted()).font(.title3.weight(.semibold)).foregroundStyle(ZerosColor.ink)
                        }
                        Text(list.title).font(.subheadline).foregroundStyle(ZerosColor.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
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

/// The board's View menu, as on the Mac: how lists group, what rows show, and compact rows. Saved for the account.
struct WorkspaceViewMenu: View {
    let store: WorkspaceStore

    var body: some View {
        Menu {
            Section("Group by") {
                ForEach(WorkspaceGrouping.allCases, id: \.self) { grouping in
                    // A tick on the one chosen; choosing it again changes nothing.
                    Toggle(isOn: Binding(get: { store.view.grouping == grouping },
                                         set: { picked in if picked { store.change { $0.grouping = grouping } } })) {
                        Label { Text(grouping.title) } icon: { Image(grouping.icon) }
                    }
                }
            }
            Section("Show") {
                Toggle(isOn: binding(\.showPullRequests)) { Label("Pull requests", image: "lucide-git-pull-request") }
                Toggle(isOn: binding(\.showLastUpdated)) { Label("Last updated", image: "lucide-clock-4") }
                Toggle(isOn: binding(\.showArchived)) { Label("Archived", image: "lucide-archive") }
            }
            Section {
                Toggle(isOn: binding(\.compact)) { Label("Compact rows", image: "lucide-rows-2") }
            }
        } label: {
            Label { Text("View options") } icon: { Image("lucide-list-filter") }
        }
    }

    private func binding(_ key: WritableKeyPath<WorkspaceView, Bool>) -> Binding<Bool> {
        Binding(get: { store.view[keyPath: key] }, set: { value in store.change { $0[keyPath: key] = value } })
    }
}

extension WorkspaceGrouping {
    var title: LocalizedStringKey {
        switch self {
        case .repository: "Repository"
        case .status: "Status"
        case .pullRequest: "Pull request"
        case .lastUpdated: "Last updated"
        case .placement: "Where it runs"
        }
    }

    var icon: String {
        switch self {
        case .repository: "lucide-folder-git-2"
        case .status: "lucide-circle-dot"
        case .pullRequest: "lucide-git-pull-request"
        case .lastUpdated: "lucide-clock-4"
        case .placement: "lucide-cloud"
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

    /// The same name as a string, for a list's heading and bar.
    var titleText: String {
        switch self {
        case .all: String(localized: "All agents")
        case .needsYou: String(localized: "Needs you")
        case .working: String(localized: "Working")
        case .idle: String(localized: "Idle")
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
