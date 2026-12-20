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
            ScreenHeading(title: Text("Home"))
            // The board's one notice sits under the title, where the cards start.
            if let notice = StaleNotice.of(store.page(store.activeFilter), online: scope.chats.online) {
                StaleBanner(notice: notice, chats: scope.chats) { await store.load() }
                    .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 8, trailing: 16))
                    .listRowSeparator(.hidden)
                    .listRowBackground(ZerosColor.canvas)
            }
            if active.isEmpty {
                if (page?.value == nil && page?.failed != true) || archivedReading {
                    HomeLoading(wide: typeSize.isAccessibilitySize)
                }
                // Archived workspaces stay reachable while nothing else is left.
                if archivedShown(store) { archivedRow(store, first: true) }
            } else {
                Section { smartLists(store) }
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                let groups = store.repositoryGroups()
                Section {
                    ForEach(groups, id: \.repository) { group in
                        NavigationLink(value: Route.list(scope.key, .repository(group.repository))) {
                            HStack(spacing: 14) {
                                RepositoryLogo(repository: group.repository)
                                Text(group.repository.repositoryName).foregroundStyle(ZerosColor.ink)
                                Spacer(minLength: 8)
                                HStack(spacing: 7) {
                                    Text(group.rows.count.formatted()).font(.subheadline).foregroundStyle(ZerosColor.quiet)
                                    RowChevron()
                                }
                                .accessibilityHidden(true)
                            }
                            .frame(minHeight: 52)
                        }
                        .navigationLinkIndicatorVisibility(.hidden)
                        // As on the Accessibility board: "Zeros-Internal, 6 workspaces".
                        .accessibilityValue(Text("^[\(group.rows.count) workspace](inflect: true)"))
                        .accessibilityIdentifier("repository-" + group.repository)
                        .boardRow(last: group.repository == groups.last?.repository)
                    }
                } header: {
                    BoardSectionTitle(title: "Repositories")
                } footer: {
                    if store.isPersonal {
                        Text("From the latest 200 workspaces, including archived.").font(.footnote)
                            .foregroundStyle(ZerosColor.quiet)
                            .padding(.horizontal, 20).padding(.vertical, 8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .listRowInsets(EdgeInsets())
                    }
                }
                archivedRow(store, first: false)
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
                        BoardEmptyState(title: "No workspaces yet", message: "Describe a task below to start one.") {
                            DomainGlyph.workspaces.image.resizable().scaledToFit().frame(width: 36, height: 36)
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
        .headingTitle(String(localized: "Home"))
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
        .boardBottomBar {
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
        .padding(.horizontal, 16)
    }

    /// With nothing active, the Archived row shows only while there are archived workspaces.
    private func archivedShown(_ store: WorkspaceStore) -> Bool {
        (store.archivedCount ?? 0) > 0 || store.archivedCountIsPartial
    }

    /// Its own group below the repositories, as on the board: quieter, with no lines.
    private func archivedRow(_ store: WorkspaceStore, first: Bool) -> some View {
        Section {
            NavigationLink(value: Route.list(scope.key, .archived)) {
                HStack(spacing: 14) {
                    Image("lucide-archive").font(.body).foregroundStyle(ZerosColor.quiet).frame(width: 22)
                    Text("Archived").foregroundStyle(ZerosColor.secondary)
                    Spacer(minLength: 8)
                    HStack(spacing: 7) {
                        // Only the archived list's first page is read here: more pages make the count a floor, and an
                        // empty first page with more to come says nothing yet.
                        if let count = store.archivedCount, count > 0 || !store.archivedCountIsPartial {
                            Text(verbatim: count.formatted() + (store.archivedCountIsPartial ? "+" : ""))
                                .font(.subheadline).foregroundStyle(ZerosColor.quiet)
                        }
                        RowChevron()
                    }
                }
                .frame(minHeight: 22)
            }
            .navigationLinkIndicatorVisibility(.hidden)
            .accessibilityIdentifier("archived-list")
            .listRowInsets(EdgeInsets(top: first ? 15 : 25, leading: 20, bottom: 15, trailing: 20))
            .listRowSeparator(.hidden)
            .listRowBackground(ZerosColor.canvas)
        }
    }


    private var organizationMenu: some View {
        let current = session.organizations.first(where: { $0.id == scope.key.organizationID })?.name ?? ""
        return Menu {
            // As on the board: "Organization", then each one with its letter tile and a tick on the current one.
            // Ticks, as the View menu draws them: an inline picker in the section dropped the section's title.
            Section("Organization") {
                ForEach(Array(session.organizations.enumerated()), id: \.element.id) { index, org in
                    Toggle(isOn: Binding(get: { scope.key.organizationID == org.id },
                                         set: { picked in if picked { session.select(org.id) } })) {
                        Label { Text(verbatim: org.name) } icon: {
                            let tone = Self.tileTone(index)
                            Image(systemName: Self.tileSymbol(org.name)).symbolRenderingMode(.palette)
                                .foregroundStyle(tone.letter, tone.tile)
                        }
                    }
                }
            }
            Section {
                Button { settingsOpen = true } label: { Label("Settings", image: "lucide-settings") }
            }
            #if DEBUG
            if session.native != nil { Button("Request counts") { diagnosticsSheet = true } }
            #endif
        } label: {
            // The board's avatar: your initial on a violet disc, in the bar's glass circle.
            AvatarDisc(name: accountName)
        }
        // As on the Accessibility board: "Account and organization, Zeros".
        .accessibilityLabel("Account and organization")
        .accessibilityValue(current)
        .accessibilityIdentifier("Organization")
    }

    /// Whose avatar it is: the account's name, or its email before the server knows a name.
    private var accountName: String {
        guard let user = session.identity.value?.user else { return "" }
        return user.displayName ?? user.email
    }
}

extension WorkspaceHome {
    /// "e.square.fill" for "Example": the board's letter tile; a person when the name doesn't start with a Latin letter.
    static func tileSymbol(_ name: String) -> String {
        guard let first = name.first?.lowercased(), first.count == 1,
              let scalar = first.unicodeScalars.first, ("a"..."z").contains(Character(scalar)) else {
            return "person.crop.square.fill"
        }
        return first + ".square.fill"
    }

    /// The tiles' colours in turn, as on the board: light, violet, then blue.
    static func tileTone(_ index: Int) -> (letter: Color, tile: Color) {
        switch index % 3 {
        case 0: (ZerosColor.canvas, ZerosColor.ink)
        case 1: (Color("violet-on-bg"), Color("violet-bg"))
        default: (Color("accent-on-bg"), Color("accent-bg"))
        }
    }
}

/// Home's composer, as on the board: a 62pt glass pill with + and the mic in quiet discs, and "Plan, ask, build…". The
/// pill opens the new workspace sheet; the mic opens it listening.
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
                    ComposerDisc(image: "lucide-plus")
                }
                .accessibilityLabel("More ways to start")
                .accessibilityIdentifier("home-plus-menu")
            }
            Button(action: action) {
                HStack(spacing: 9) {
                    if !folded { ComposerDisc(image: "lucide-plus") }
                    // Shorter at the accessibility sizes, as on the Accessibility board, so it stays one line.
                    let prompt: LocalizedStringKey = typeSize.isAccessibilitySize ? "Plan, ask…" : "Plan, ask, build…"
                    // Secondary, not the board's quieter grey: on the glass the quieter grey fails the contrast audit.
                    Text(prompt).foregroundStyle(ZerosColor.secondary)
                    Spacer(minLength: 0)
                }
                .padding(.leading, folded ? 9 : 0)
                .frame(minHeight: 44)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("New Workspace")
            if !folded, let dictate {
                Button(action: dictate) { ComposerDisc(image: "lucide-mic") }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Dictate a new workspace").accessibilityIdentifier("home-voice")
            }
        }
        .padding(.leading, 8).padding(.trailing, 6).padding(.vertical, 9)
        .glassEffect(.regular, in: .capsule)
        .padding(.horizontal, 14)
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
                    .background(Color("bg3"), in: .rect(cornerRadius: 20))
                    .overlay { RoundedRectangle(cornerRadius: 20).strokeBorder(ZerosColor.ink.opacity(0.07)) }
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
            BoardSectionTitle(title: "Repositories")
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
            // As on the board: the raised surface, 20pt corners and a faint edge.
            .background(Color("bg3"), in: .rect(cornerRadius: 20))
            .overlay { RoundedRectangle(cornerRadius: 20).strokeBorder(ZerosColor.ink.opacity(0.07)) }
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

    /// The card's mark, as on the board: the workspaces glyph, a 10pt dot (quiet grey while the list is empty), or the
    /// Run stream in yellow while agents work.
    @ViewBuilder func icon(active: Bool) -> some View {
        switch self {
        case .all:
            DomainGlyph.workspaces.image.resizable().scaledToFit().foregroundStyle(ZerosColor.secondary)
                .frame(width: 20, height: 20)
        case .needsYou: StatusDot(color: active ? Color("orange-text") : Color("bg5"))
        case .working:
            if active {
                RunStream(tint: Color("yellow-text"), side: 15).frame(width: 20, height: 20)
            } else {
                StatusDot(color: Color("bg5"))
            }
        case .idle: StatusDot(color: Color("bg5"))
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
