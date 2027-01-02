import SwiftUI
import ZerosCore

/// What Home shows besides its list.
@Observable final class HomeState {
    /// Counts the taps on Home in its own bottom bar, each of which goes to its top.
    var toTop = 0
    var settingsOpen = false
    /// Home's sections stand in the list's place to be put in order, from the View menu.
    var arranging = false
    #if DEBUG
    var requestCounts = false
    #endif
}

/// Home, the Mac sidebar as a page: the organization's workspaces in groups that fold, under the View menu's choices.
struct WorkspaceHome: View {
    let session: SessionStore
    let scope: OrganizationStores
    @Bindable var state: HomeState
    @Binding var place: HomePlace
    var newWorkspace: () -> Void = {}
    var dictate: () -> Void = {}
    var startIn: (SessionEntry) -> Void = { _ in }
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    /// Names the Recency groups, so they move at midnight with the ages in the rows.
    @State private var today = Date()
    /// The list is read again because you pulled it down, until it has closed again. The loader takes the first line's
    /// place.
    @State private var pulled = false
    /// From the touch that moves the list until it rests.
    @State private var moving = false
    @State private var kept = Kept()
    @State private var safeBottom: CGFloat = 0
    /// Since when the list is read again because you tapped the notice.
    @State private var retrying: Date?
    @State private var stopNotice: SessionNotice?
    /// The notice VoiceOver last spoke.
    @State private var told: HomeNotice?

    /// The list's first line above the rows: the notice, or the loader after a tap on it.
    private enum TopLine: Equatable {
        case notice(HomeNotice), loader(since: Date)
    }

    /// What the list shows. It keeps its first line until it has closed again, and its workspaces while it moves: pulled
    /// down, it would jump by a row that comes or goes.
    private final class Kept {
        var top: TopLine?
        var groups: [RowGroup<WorkspaceStore.HomeEntry>] = []
    }

    var body: some View {
        let store = scope.workspaces
        let content: HomeContent = scope.newWorkspace.starts.contains { !$0.awaitingDecision } ? .rows : store.home
        let arranging = state.arranging
        Group {
            if arranging {
                SectionOrder(store: store, today: today)
            } else {
                ScrollViewReader { list in
                    home(store, content).onChange(of: state.toTop) {
                        guard let first = store.groups(now: today, starts: scope.newWorkspace.starts).first,
                              let top = first.key == .all ? first.rows.first?.id : first.key.id else { return }
                        withAnimation(reduceMotion ? nil : .default) {
                            list.scrollTo(top, anchor: .top)
                            // Above the first group while it shows, and nothing to scroll to otherwise.
                            list.scrollTo(HomeNoticePill.row, anchor: .top)
                        }
                    }
                }
            }
        }
        .safeAreaInset(edge: .top) {
            if scope.newWorkspace.shareNeedsCheck && scope.canReceiveShares {
                Button("Shared session waiting. Check again") {
                    Task { await scope.receiveSharedStarts(refresh: true) }
                }
                .frame(minHeight: 44).buttonStyle(.glass).disabled(!scope.chats.online)
            }
        }
        .overlay(alignment: .top) {
            if let stopNotice {
                SessionNoticePill(notice: stopNotice).task(id: stopNotice.id) {
                    do { try await Task.sleep(for: SessionNotice.duration(.seconds(3))) } catch { return }
                    self.stopNotice = nil
                }
            }
        }
        .toolbar {
            // Where there is nothing to arrange the View menu goes. With only archived workspaces left it shows them, and
            // where they couldn't be read it hides them again.
            if arranging {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { withAnimation(reduceMotion ? nil : .snappy(duration: 0.25)) { state.arranging = false } }
                        .fontWeight(.semibold)
                }
            } else if content != .empty, content != .unavailable || store.view.includesArchived {
                ToolbarItem(placement: .topBarTrailing) {
                    WorkspaceViewMenu(store: store) {
                        withAnimation(reduceMotion ? nil : .snappy(duration: 0.25)) { state.arranging = true }
                    }
                }
            }
        }
        #if DEBUG
        .sheet(isPresented: $state.requestCounts) {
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

    private func home(_ store: WorkspaceStore, _ content: HomeContent) -> some View {
        let organization = organization, connection = scope.chats.connection
        let cloud = organization?.workspaceCapabilities.cloud ?? true, viewOnly = organization?.viewOnly ?? false
        let notice = content == .unavailable ? nil
            : HomeNotice.of(store.page(store.shownFilter), missed: store.page(store.activeFilter)?.missed == true,
                            online: connection.online, reconnecting: connection.reconnecting, viewOnly: viewOnly)
        if !pulled {
            kept.top = if let retrying { .loader(since: retrying) } else if let notice { .notice(notice) } else { nil }
        }
        if !pulled || !moving { kept.groups = content == .rows ? store.groups(now: today, starts: scope.newWorkspace.starts) : [] }
        let top = kept.top, groups = kept.groups
        let filteredOut = content == .rows && groups.allSatisfy(\.rows.isEmpty)
        // Only where the server lets you start a workspace, and never under a list that couldn't be read.
        let composes = cloud && !viewOnly && content != .unavailable
        // A read you asked for says itself what it came to, and where Home doesn't show only the network matters.
        let quiet = pulled || retrying != nil || place != .home && notice != .offline
        return List {
            if let top {
                Group {
                    switch top {
                    case .notice(let notice): HomeNoticePill(notice: notice) { retry(store) }
                    case .loader(let since): RunStream(phase: 0, since: since)
                    }
                }
                .frame(maxWidth: .infinity, minHeight: HomeNoticePill.height)
                .opacity(pulled ? 0 : 1)
                .allowsHitTesting(!pulled)
                .accessibilityHidden(pulled)
                .homeFirstRow()
                .noticeRow()
            }
            switch content {
            case .loading: HomeLoading(first: top == nil)
            case .rows: if !filteredOut { rows(of: groups, in: store, first: top == nil) }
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
                        let organization = scope.key.organizationID, filtered = store.homeView.changed(.filter, in: organization)
                        let sections = store.arrangement(now: today).map(\.key)
                        store.change { if filtered { $0.reset(.filter, in: organization) } else { $0.unhide(sections) } }
                    }
                }
            case .unavailable:
                WorkspacesUnavailable(online: connection.online) { await store.openHome(refresh: true) }
            case .empty, .onlyArchived:
                if cloud {
                    QuietScreen(line: "No workspaces yet")
                } else {
                    QuietScreen(line: "Cloud workspaces are off").accessibilityIdentifier("cloud-off")
                }
            }
        }
        // Headings and compact rows are lower than a list's own rows.
        .environment(\.defaultMinListRowHeight, 0)
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(ZerosColor.canvas)
        .tint(ZerosColor.ink)
        .streamRefreshable(online: connection.online, below: pulled && top != nil ? HomeNoticePill.height : 0) {
            withAnimation(motion) { pulled = true }
            Task { await scope.icons.refresh(asked: true) }
            if viewOnly { Task { await session.accessMayHaveEnded(scope.key) } }
            await store.openHome(refresh: true)
            if store.missed { told = .notUpToDate }
            return !store.missed
        } closed: {
            withAnimation(motion) { pulled = false }
        }
        .onScrollPhaseChange { _, phase in moving = phase != .idle }
        .animation(motion, value: top)
        // Spoken once as it appears, without moving focus.
        .onChange(of: quiet ? told : notice, initial: true) { _, notice in
            guard notice != told else { return }
            told = notice
            if let notice { AccessibilityNotification.Announcement(notice.words).post() }
        }
        .onChange(of: connection.online && !connection.reconnecting) { _, back in if back { catchUp(store) } }
        .onChange(of: scenePhase) { _, phase in
            guard phase == .active else { return }
            catchUp(store)
            // The seat may have come meanwhile.
            if viewOnly { Task { await session.accessMayHaveEnded(scope.key) } }
        }
        // The last active workspace can leave while Home shows: whether any are archived is read then.
        .task(id: content) { if content == .loading { await store.openHome() } }
        // iOS 26 adds a margin of its own otherwise.
        .contentMargins(.top, 0, for: .scrollContent)
        .onReceive(NotificationCenter.default.publisher(for: .NSCalendarDayChanged).receive(on: DispatchQueue.main)) { _ in
            today = Date()
        }
        // iOS 27 draws a lighter band with a line under the bar otherwise.
        .scrollEdgeEffectStyle(.soft, for: .top)
        // The bar brings its own fade; Apple's draws a lighter band with a hard upper edge behind the composer.
        .scrollEdgeEffectHidden(true, for: .bottom)
        .safeAreaBar(edge: .bottom, spacing: 0) {
            VStack(spacing: ComposerSize.homeBarGap) {
                // Over the fade behind the bar.
                if composes { HomeComposer(action: newWorkspace, dictate: dictate, draft: scope.newWorkspace).zIndex(1) }
                PlaceBar(place: place, here: .home, covers: composes ? 40 : 0) { next in
                    if next == .home { state.toTop += 1 }
                    place = next
                }
            }
            // The same with and without the field, and in Search: the icons stand still when you go from one to the other.
            .padding(.bottom, ComposerSize.bottomGap(safeBottom))
        }
        .readsBottomInset(into: $safeBottom)
        // Home has no field of its own: Search's keyboard moves nothing here.
        .ignoresSafeArea(.keyboard, edges: .bottom)
    }

    private var motion: Animation? { reduceMotion ? nil : .snappy(duration: 0.25) }

    private var organization: CloudOrganizationSummary? {
        session.organizations.first { $0.id == scope.key.organizationID }
    }

    /// From the notice: the list is read again with the loader in its place, as pulling the list down does.
    private func retry(_ store: WorkspaceStore) {
        guard retrying == nil else { return }
        withAnimation(motion) { retrying = .now }
        Task {
            // Shorter, the loader would only flash.
            async let least: Void? = try? await Task.sleep(for: .milliseconds(500))
            AccessibilityNotification.Announcement(String(localized: "Updating")).post()
            await store.openHome(refresh: true)
            _ = await least
            if store.missed { told = .notUpToDate }
            AccessibilityNotification.Announcement(store.missed ? String(localized: "Not up to date")
                : String(localized: "Up to date")).post()
            withAnimation(motion) { retrying = nil }
        }
    }

    /// A list that couldn't be read is asked for again when there is reason to think that it comes now.
    private func catchUp(_ store: WorkspaceStore) {
        guard store.missed else { return }
        Task { await store.openHome(refresh: true) }
    }

    /// `first`: nothing stands above the rows.
    private func rows(of groups: [RowGroup<WorkspaceStore.HomeEntry>], in store: WorkspaceStore, first: Bool) -> some View {
        ForEach(groups, id: \.key) { group in
            let leads = group.key == groups.first?.key
            if group.key != .all { heading(group, gap: leads ? 0 : 8, first: first && leads, in: store) }
            if !store.view.folds(group.key) {
                // Only a heading names the repository: elsewhere its logo stands at the row's end.
                let showsRepository = group.key.repository == nil
                if group.parts.isEmpty {
                    rows(group.rows, showsRepository: showsRepository, first: first && group.key == .all)
                }
                ForEach(group.parts, id: \.key) { part in
                    heading(part, gap: 4, in: store)
                    if !store.view.folds(part.key) { rows(part.rows, showsRepository: showsRepository) }
                }
            }
        }
    }

    private func heading(_ group: RowGroup<WorkspaceStore.HomeEntry>, gap: CGFloat, first: Bool = false,
                         in store: WorkspaceStore) -> some View {
        let folded = store.view.folds(group.key)
        let target = scope.canStartWorkspace ? group.sessionEntry : nil
        return GroupHeading(group: group.key, count: group.rows.count, folded: folded, gap: gap, first: first,
                            start: target.map { target in { startIn(target) } }) {
            withAnimation(reduceMotion ? nil : .snappy(duration: 0.25)) { store.change { $0.fold(group.key, !folded) } }
        }
        .id(group.key.id)
    }

    private func rows(_ rows: [WorkspaceStore.HomeEntry], showsRepository: Bool, first: Bool = false) -> some View {
        ForEach(rows, id: \.id) { entry in
            let leads = first && entry.id == rows.first?.id
            switch entry {
            case .workspace(let row):
                WorkspaceRowLink(scope: scope, row: row, showsRepository: showsRepository, first: leads)
                    .swipeActions(edge: .trailing) { stopAction(row) }
            case .start(let item):
                StartingWorkspaceRow(item: item, scope: scope, showsRepository: showsRepository, first: leads)
            }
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
                    Task {
                        if await chatStore.sender.stopTurn() == .newerTurn {
                            let words = SessionStopNotice.newerTurn.text
                            stopNotice = SessionNotice(id: UUID().uuidString, words: words)
                            AccessibilityNotification.Announcement(words).post()
                        }
                    }
                }
            } label: {
                Label("Stop", systemImage: "stop.fill")
            }
            .tint(.red)
            .accessibilityIdentifier("stop-" + row.id)
        }
    }
}

@MainActor extension RowGroup where Row == WorkspaceStore.HomeEntry {
    var sessionEntry: SessionEntry? {
        let repository: String?
        if case .part(let inner, _) = key { repository = inner.repository }
        else { repository = key.repository }
        guard let repository else { return nil }
        let ids = Set(rows.compactMap { entry -> String? in
            switch entry {
            case .workspace(let row): row.projectId
            case .start(let start): start.receipt.project?.id
            }
        })
        return .heading(repository: repository, projectID: ids.count == 1 ? ids.first : nil)
    }
}

/// A group of Home: its repository's logo, its name, how many it holds, and the chevron that folds it. A group inside
/// another is smaller and stands in line with the names of the rows.
private struct GroupHeading: View {
    let group: RowGroupKey
    let count: Int
    let folded: Bool
    /// Above it.
    let gap: CGFloat
    let first: Bool
    let start: (() -> Void)?
    let toggle: () -> Void

    private var label: some View {
        let part = if case .part = group { true } else { false }
        return HStack(spacing: 10) {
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
        .frame(minHeight: part && start == nil ? 34 : 44)
        .contentShape(.rect)
    }

    var body: some View {
        Group {
            if let start {
                // One native control decides between a tap to fold and a hold for the menu.
                Menu {
                    Button("New session in \(group.title)", systemImage: "plus", action: start)
                } label: {
                    label
                } primaryAction: {
                    toggle()
                }
                .menuIndicator(.hidden)
            } else {
                Button(action: toggle) { label }
            }
        }
        .buttonStyle(.plain)
        .accessibilityActions {
            if let start { Button("New session in \(group.title)", action: start) }
        }
        .accessibilityLabel(Text(verbatim: group.title))
        .accessibilityValue(folded ? Text("^[\(count) workspace](inflect: true), collapsed")
                                   : Text("^[\(count) workspace](inflect: true), expanded"))
        .accessibilityAddTraits(.isHeader)
        .accessibilityIdentifier("group-" + group.id)
        .homeFirstRow(first)
        .listRowInsets(EdgeInsets(top: gap, leading: 0, bottom: 0, trailing: 0))
        .listRowSeparator(.hidden)
        .listRowBackground(ZerosColor.canvas)
    }
}

struct HomeComposer: View {
    let action: () -> Void
    var dictate: (() -> Void)? = nil
    let draft: WorkspaceDraft

    private var preview: String? {
        guard draft.pending == nil else { return nil }
        let words = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
        return words.isEmpty ? draft.attachments.first?.name : String(words.prefix(120))
    }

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
                    ComposerPlus()
                }
                .accessibilityLabel("More ways to start")
                .accessibilityIdentifier("home-plus-menu")
            }
            Button(action: action) {
                HStack(spacing: ComposerSize.buttonGap) {
                    if !folded { ComposerPlus().composerTouch(ComposerSize.fieldButton).accessibilityHidden(true) }
                    // Shorter at the accessibility sizes, as on the Accessibility board, so it stays one line.
                    let prompt: LocalizedStringKey = typeSize.isAccessibilitySize ? "Plan, ask…" : "Plan, ask, build…"
                    // Secondary, not the board's quieter grey: on the glass the quieter grey fails the contrast audit.
                    if let preview {
                        if let bytes = draft.attachments.lazy.compactMap(\.preview).first, let image = UIImage(data: bytes) {
                            Image(uiImage: image).resizable().scaledToFill().frame(width: 32, height: 32)
                                .clipShape(.rect(cornerRadius: 8)).accessibilityHidden(true)
                        }
                        Text(verbatim: preview).lineLimit(1).foregroundStyle(ZerosColor.ink)
                    } else {
                        Text(prompt).foregroundStyle(ZerosColor.secondary)
                    }
                    Spacer(minLength: 0)
                }
                .padding(.leading, folded ? ComposerSize.buttonGap - ComposerSize.touchInset : 0)
                .frame(minHeight: ComposerSize.fieldHeight)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("New Workspace")
            .accessibilityValue(Text(verbatim: preview ?? ""))
            if preview != nil {
                Button(action: action) {
                    ComposerAction(kind: .send, side: ComposerSize.fieldButton).dynamicTypeSize(.large)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Continue draft")
            } else if !folded, let dictate {
                ComposerRoundButton(image: "lucide-mic", label: "Dictate a new workspace",
                                    side: ComposerSize.fieldButton, action: dictate)
                    .frame(width: ComposerSize.touch)
                    .accessibilityIdentifier("home-voice")
            }
        }
        .padding(.leading, folded ? ComposerSize.leading - ComposerSize.touchInset : ComposerSize.leading)
        .padding(.trailing, ComposerSize.trailing - ComposerSize.touchInset)
        .modifier(ComposerGlass(interactive: true))
        .contentShape(.accessibility, .rect)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("home-composer")
        .padding(.horizontal, ComposerSize.fieldMargin)
    }
}

/// Home's first read, as on the board: the shapes of its headings and rows in place, pulsing gently.
private struct HomeLoading: View {
    /// Nothing stands above it.
    let first: Bool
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
            .homeFirstRow(first && index == 0)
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

private extension View {
    /// The row of Home's notice, or of the loader in its place.
    func noticeRow() -> some View {
        id(HomeNoticePill.row)
            .accessibilityIdentifier(HomeNoticePill.row)
            .listRowInsets(EdgeInsets())
            .listRowSeparator(.hidden)
            .listRowBackground(ZerosColor.canvas)
    }
}
