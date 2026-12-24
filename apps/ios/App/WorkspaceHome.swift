import SwiftUI
import ZerosCore

/// The root screen: Home, the Mac sidebar as a page, with the organization's workspaces in groups that fold under the View
/// menu's choices, and Search beside it. The bottom menu switches between the two.
struct WorkspaceHome: View {
    let session: SessionStore
    let scope: OrganizationStores
    @Binding var place: HomePlace
    /// Opens the new workspace composer, a sheet over Home as on the board.
    var newWorkspace: () -> Void = {}
    /// Opens the same sheet listening, from the composer's mic.
    var dictate: () -> Void = {}
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var settingsOpen = false
    /// Search is made when you first go there, then kept with what you typed.
    @State private var searched = false
    /// Home's sections stand in the list's place to be put in order, from the View menu.
    @State private var arranging = false
    /// Names the Recency groups, so they move at midnight with the ages in the rows.
    @State private var today = Date()
    #if DEBUG
    @State private var diagnosticsSheet = false
    #endif

    var body: some View {
        let store = scope.workspaces
        let content = store.home
        ZStack {
            ScrollViewReader { list in
                home(store, content) {
                    guard let first = store.groups(now: today).first,
                          let top = first.key == .all ? first.rows.first?.id : first.key.id else { return }
                    withAnimation(reduceMotion ? nil : .default) {
                        list.scrollTo(top, anchor: .top)
                        // Above the first group while it shows, and nothing to scroll to otherwise.
                        list.scrollTo(StaleBanner.row, anchor: .top)
                    }
                }
            }
            .homePlace(shown: place == .home && !arranging)
            if searched {
                WorkspaceSearch(scope: scope) { place = .home }.homePlace(shown: place == .search)
            }
            if arranging { SectionOrder(store: store, today: today) }
        }
        // The bar shows no title, as on the board; the name is for VoiceOver and the back button's menu.
        .navigationTitle(place.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(removing: .title)
        .toolbar {
            // The disc fills the button, so it brings its own shape in place of the bar's glass.
            ToolbarItem(placement: .topBarLeading) { organizationMenu }.sharedBackgroundVisibility(.hidden)
            // Where there is nothing to arrange the View menu goes. With only archived workspaces left it shows them, and
            // where they couldn't be read it hides them again.
            if arranging {
                ToolbarItem(placement: .topBarTrailing) { Button("Done") { arrange(false) }.fontWeight(.semibold) }
            } else if place == .home, content != .empty, content != .unavailable || store.view.includesArchived {
                ToolbarItem(placement: .topBarTrailing) { WorkspaceViewMenu(store: store) { arrange(true) } }
            }
        }
        // Pushed, as on the Settings board: it opens with a back button, not as a sheet.
        .navigationDestination(isPresented: $settingsOpen) { SettingsView(session: session) }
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

    private func arrange(_ on: Bool) {
        withAnimation(reduceMotion ? nil : .snappy(duration: 0.25)) { arranging = on }
    }

    private func home(_ store: WorkspaceStore, _ content: HomeContent, toTop: @escaping () -> Void) -> some View {
        let cloud = session.organizations.first { $0.id == scope.key.organizationID }?.workspaceCapabilities.cloud ?? true
        let groups = content == .rows ? store.groups(now: today) : []
        let filteredOut = content == .rows && groups.allSatisfy(\.rows.isEmpty)
        return List {
            if let notice = StaleNotice.of(store.page(store.shownFilter), failed: store.page(store.activeFilter)?.failed == true,
                                           online: scope.chats.online) {
                StaleBanner(notice: notice, chats: scope.chats) { await store.load() }
                    .id(StaleBanner.row)
                    .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 8, trailing: 16))
                    .listRowSeparator(.hidden)
                    .listRowBackground(ZerosColor.canvas)
            }
            switch content {
            case .loading: HomeLoading()
            case .rows: if !filteredOut { rows(of: groups, in: store) }
            case .unavailable, .empty, .onlyArchived: EmptyView()
            }
        }
        .overlay {
            switch content {
            case .loading: EmptyView()
            case .rows:
                if filteredOut {
                    QuietScreen(line: "No workspaces match these filters", button: "Reset filters") {
                        // Without a filter it is hidden sections that hold the workspaces back.
                        let organization = scope.key.organizationID, filtered = store.view.changed(.filter, in: organization)
                        store.change { if filtered { $0.reset(.filter, in: organization) } else { $0.showEveryGroup() } }
                    }
                }
            case .unavailable:
                WorkspacesUnavailable(online: scope.chats.online) { await store.openHome(refresh: true) }
            case .empty, .onlyArchived:
                if cloud {
                    BoardEmptyState(title: "No workspaces yet", message: "Describe a task below to start one.") {
                        DomainGlyph.workspaces.image.resizable().scaledToFit().frame(width: 36, height: 36)
                    }
                } else {
                    CloudOff(personal: store.isPersonal)
                }
            }
        }
        // Headings and compact rows are lower than a list's own rows.
        .environment(\.defaultMinListRowHeight, 0)
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(ZerosColor.canvas)
        .tint(ZerosColor.ink)
        .streamRefreshable(online: scope.chats.online) {
            await store.openHome(refresh: true)
            return store.page(store.activeFilter)?.failed != true
        }
        // The last active workspace can leave while Home shows: whether any are archived is read then.
        .task(id: content) { if content == .loading { await store.openHome() } }
        // The list starts right under the bar, as on the board; iOS 26 adds its own margin otherwise.
        .contentMargins(.top, 0, for: .scrollContent)
        .onReceive(NotificationCenter.default.publisher(for: .NSCalendarDayChanged).receive(on: DispatchQueue.main)) { _ in
            today = Date()
        }
        .boardBottomBar {
            VStack(spacing: 10) {
                // The server refuses a cloud workspace where cloud is off, so there is nothing to start here.
                if cloud { HomeComposer(action: newWorkspace, dictate: dictate) }
                HomeMenu(place: .home) { next in
                    if next == .home { return toTop() }
                    searched = true
                    place = next
                }
            }
        }
        // Home has no field of its own: Search's keyboard moves nothing here.
        .ignoresSafeArea(.keyboard, edges: .bottom)
    }

    private func rows(of groups: [RowGroup<CloudWorkspaceDocument>], in store: WorkspaceStore) -> some View {
        ForEach(groups, id: \.key) { group in
            if group.key != .all { heading(group, first: group.key == groups.first?.key, in: store) }
            if !store.view.folds(group.key) {
                // Only a heading names the repository: elsewhere its logo stands at the row's end.
                let showsRepository = group.key.repository == nil
                if group.parts.isEmpty { rows(group.rows, showsRepository: showsRepository) }
                ForEach(group.parts, id: \.key) { part in
                    heading(part, first: false, in: store)
                    if !store.view.folds(part.key) { rows(part.rows, showsRepository: showsRepository) }
                }
            }
        }
    }

    private func heading(_ group: RowGroup<CloudWorkspaceDocument>, first: Bool, in store: WorkspaceStore) -> some View {
        let folded = store.view.folds(group.key)
        return GroupHeading(group: group.key, count: group.rows.count, folded: folded, first: first) {
            withAnimation(reduceMotion ? nil : .snappy(duration: 0.25)) { store.change { $0.fold(group.key, !folded) } }
        }
        .id(group.key.id)
    }

    private func rows(_ rows: [CloudWorkspaceDocument], showsRepository: Bool) -> some View {
        ForEach(rows, id: \.id) { row in
            WorkspaceRowLink(scope: scope, row: row, showsRepository: showsRepository)
                .swipeActions(edge: .trailing) { stopAction(row) }
        }
    }

    /// Swipe a working row to stop it, as on the Send board: at once, like Stop in the chat, and any queue in that chat
    /// pauses. Only where you may run the agent.
    @ViewBuilder private func stopAction(_ row: CloudWorkspaceDocument) -> some View {
        let store = scope.workspaces
        let workspace = scope.key.workspace(row.id)
        if store.status(of: row) == .working, store.canStartSession(in: workspace) {
            Button {
                let running = (store.live[row.id.lowercased()] ?? [:]).filter { $0.value.isRunning }.map(\.key)
                for chat in running {
                    guard let chatStore = scope.chats.store(for: ChatCacheKey(workspace: workspace, chatID: chat)) else { continue }
                    Task { await chatStore.sender.stopTurn() }
                }
            } label: {
                Label("Stop", systemImage: "stop.fill")
            }
            .tint(.red)
            .accessibilityIdentifier("stop-" + row.id)
        }
    }

    private var organizationMenu: some View {
        let current = session.organizations.first(where: { $0.id == scope.key.organizationID })?.name ?? ""
        return Menu {
            // As on the board: "Organization", then each one with its letter disc and a tick on the current one.
            // Ticks, as the View menu draws them: an inline picker in the section dropped the section's title.
            Section("Organization") {
                ForEach(session.organizations, id: \.id) { org in
                    Toggle(isOn: Binding(get: { scope.key.organizationID == org.id },
                                         set: { picked in if picked { session.select(org.id) } })) {
                        Label { Text(verbatim: org.name) } icon: {
                            Image(systemName: Self.discSymbol(org.name)).symbolRenderingMode(.palette)
                                .foregroundStyle(ZerosColor.secondary, Color("bg4"))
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
            AvatarDisc(name: accountName, side: 44, share: 0.34)
                .overlay { Circle().strokeBorder(ZerosColor.ink.opacity(0.14), lineWidth: 0.5) }
                // The bar sets an item 10 points in, where its glass would begin. The disc stands in the glass's place.
                .padding(.horizontal, -10)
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
    /// "e.circle.fill" for "Example"; a person when the name doesn't start with a Latin letter.
    static func discSymbol(_ name: String) -> String {
        guard let first = name.first?.lowercased(), first.count == 1,
              let scalar = first.unicodeScalars.first, ("a"..."z").contains(Character(scalar)) else {
            return "person.crop.circle.fill"
        }
        return first + ".circle.fill"
    }
}

/// A group of Home: its repository's logo, its name, how many it holds, and the chevron that folds it. A group inside
/// another is smaller and stands in line with the names of the rows.
private struct GroupHeading: View {
    let group: RowGroupKey
    let count: Int
    let folded: Bool
    let first: Bool
    let toggle: () -> Void

    var body: some View {
        let part = if case .part = group { true } else { false }
        Button(action: toggle) {
            HStack(spacing: 10) {
                if let repository = group.repository { RepositoryLogo(repository: repository) }
                HStack(spacing: 7) {
                    Text(verbatim: group.title).fontWeight(.medium)
                        .foregroundStyle(group == .archived ? ZerosColor.quiet : ZerosColor.secondary)
                    Text(count.formatted()).monospacedDigit().foregroundStyle(ZerosColor.quiet)
                    Image(folded ? "lucide-chevron-right" : "lucide-chevron-down").boardFont(14)
                        .foregroundStyle(ZerosColor.quiet)
                }
                Spacer(minLength: 0)
            }
            .boardFont(part ? 14 : 15)
            .padding(.leading, part ? 44 : group.repository == nil ? 20 : 14).padding(.trailing, 20)
            .frame(minHeight: part ? 34 : 44)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: group.title))
        .accessibilityValue(folded ? Text("^[\(count) workspace](inflect: true), collapsed")
                                   : Text("^[\(count) workspace](inflect: true), expanded"))
        .accessibilityAddTraits([.isButton, .isHeader])
        .accessibilityIdentifier("group-" + group.id)
        .listRowInsets(EdgeInsets(top: first ? 0 : part ? 4 : 8, leading: 0, bottom: 0, trailing: 0))
        .listRowSeparator(.hidden)
        .listRowBackground(ZerosColor.canvas)
    }
}

/// Home's composer, as on the board: a 60pt glass pill with + and the mic in quiet discs, and "Plan, ask, build…". The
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
                HStack(spacing: 8) {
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
        .padding(.leading, 8).padding(.trailing, 6).padding(.vertical, 8)
        .glassEffect(.regular, in: .capsule)
        .padding(.horizontal, 14)
    }
}

/// Home's first read, as on the board: the shapes of its headings and rows in place, pulsing gently.
private struct HomeLoading: View {
    /// A heading's bar, then its rows' bars, in points.
    private static let shapes: [(heading: CGFloat, rows: [(CGFloat, CGFloat)])] = [
        (96, [(168, 92), (140, 72), (186, 60)]), (48, [(154, 84), (204, 96)]), (64, [(132, 88)]),
    ]

    var body: some View {
        ForEach(Self.shapes.indices, id: \.self) { index in
            let group = Self.shapes[index]
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 10) {
                    PlaceholderShape(width: 20, height: 20)
                    PlaceholderShape(width: group.heading, height: 12)
                }
                .frame(height: 44)
                ForEach(group.rows.indices, id: \.self) { row in
                    HStack(alignment: .top, spacing: 10) {
                        PlaceholderShape(width: 8, height: 8).frame(width: 20, height: 22)
                        VStack(alignment: .leading, spacing: 2) {
                            PlaceholderShape(width: group.rows[row].0, height: 13).frame(height: 22)
                            PlaceholderShape(width: group.rows[row].1, height: 10).frame(height: 20)
                        }
                    }
                    .padding(.vertical, 9)
                }
            }
            .padding(.leading, 14)
            .frame(maxWidth: .infinity, alignment: .leading)
            // One stop for VoiceOver says what is happening; the other shapes are hidden from it.
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Loading workspaces")
            .accessibilityHidden(index != 0)
            .listRowInsets(EdgeInsets(top: index == 0 ? 0 : 8, leading: 0, bottom: 0, trailing: 0))
            .listRowSeparator(.hidden)
            .listRowBackground(ZerosColor.canvas)
        }
    }
}

/// A shape that pulses gently where words will be, and holds still with Reduce Motion.
private struct PlaceholderShape: View {
    let width: CGFloat
    let height: CGFloat
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var dim = false

    var body: some View {
        RoundedRectangle(cornerRadius: 6)
            .fill(ZerosColor.ink.opacity(0.09))
            .frame(width: width, height: height)
            .opacity(dim ? 0.55 : 1)
            .onAppear {
                guard !reduceMotion else { return }
                withAnimation(.easeInOut(duration: 0.8).repeatForever(autoreverses: true)) { dim = true }
            }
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
