import SwiftUI
import ZerosCore

/// One of Home's lists: a status, a repository, or the archived workspaces.
struct WorkspaceList: View {
    let scope: OrganizationStores
    let list: HomeList
    /// Opens the new workspace sheet from the list's composer, as from Home's.
    var newWorkspace: (() -> Void)? = nil
    var dictate: (() -> Void)? = nil

    /// The repository chip picked, if any; "All" is nil.
    @State private var chosen: String?
    /// The heading has scrolled under the bar, so the bar shows the title instead.
    @State private var headingHidden = false

    private var store: WorkspaceStore { scope.workspaces }
    private var filter: ListFilter { list == .archived ? store.archivedFilter : store.activeFilter }

    /// The list's own rows, before a chip narrows them.
    private var listRows: [CloudWorkspaceDocument] {
        switch list {
        case .status(let status): return store.rows(in: status)
        case .repository(let repository): return store.documents(filter).filter { $0.repository == repository }
        case .archived: return store.documents(filter)
        }
    }

    /// Under Working, the workspaces whose agent stopped within the last day, as on the board.
    private var finishedRows: [CloudWorkspaceDocument] {
        guard list == .status(.working) else { return [] }
        return ListExtras.recentlyFinished(store.documents(filter).filter { $0.archivedAt == nil },
                                           working: { store.status(of: $0) == .working },
                                           activity: \.activityDate, now: .now)
    }

    /// One chip per repository the list shows; a repository's own list has none.
    private func repositories(_ rows: [CloudWorkspaceDocument]) -> [String] {
        if case .repository = list { return [] }
        return ListExtras.repositories(rows.map(\.repository))
    }

    /// Swipe a working row to stop it, as on the Send board: at once, like Stop in the chat, and any queue in that chat
    /// pauses. Only where you may run the agent.
    @ViewBuilder private func stopAction(_ row: CloudWorkspaceDocument) -> some View {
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

    private var isRepository: Bool {
        if case .repository = list { return true }
        return false
    }

    /// Needs you, Working and Idle sort the rows read so far instead of reading their own.
    private var sortsReadRows: Bool {
        if case .status(let status) = list { return status != .all }
        return false
    }

    var body: some View {
        let all = listRows
        let finishedAll = finishedRows
        let chips = repositories(all + finishedAll)
        // A chip whose repository left the list stops narrowing it.
        let repository = chosen.flatMap { chips.contains($0) ? $0 : nil }
        let rows = repository.map { picked in all.filter { $0.repository == picked } } ?? all
        let finished = repository.map { picked in finishedAll.filter { $0.repository == picked } } ?? finishedAll
        let page = store.page(filter)
        let loading = page?.value == nil && page?.failed != true
        // As on the board, an empty list keeps only its title and Back: there is nothing to group or add to here. A
        // status sorts the rows read so far, so its list is empty once the first page is in, with Load more still
        // below; the others wait for their last page.
        let empty = all.isEmpty && finishedAll.isEmpty && page?.value != nil && (sortsReadRows || page?.value?.nextCursor == nil)
        List {
            ListHeading(title: title, repository: isRepository ? repositoryID : nil)
            if !chips.isEmpty {
                RepositoryChips(repositories: chips, chosen: repository) { chosen = $0 }
                    .listRowInsets(EdgeInsets(top: 0, leading: 12, bottom: 4, trailing: 12))
                    .listRowSeparator(.hidden)
                    .listRowBackground(ZerosColor.canvas)
            }
            if loading && all.isEmpty {
                LoadingRows()
            }
            if rows.isEmpty && !finished.isEmpty {
                Text(emptyTitle).font(.subheadline).foregroundStyle(ZerosColor.secondary)
                    .listRowBackground(ZerosColor.canvas)
                    .listRowSeparator(.hidden)
            }
            ForEach(sections(rows), id: \.key) { section in
                Section {
                    ForEach(section.rows, id: \.id) { row in
                        WorkspaceRowLink(scope: scope, row: row, leadsWithStatus: isRepository, inArchive: list == .archived)
                            .swipeActions(edge: .trailing) { stopAction(row) }
                    }
                } header: {
                    if let title = section.key.title {
                        Text(title).font(.subheadline).foregroundStyle(ZerosColor.secondary).textCase(nil)
                    }
                }
                .listRowBackground(ZerosColor.canvas)
                .listRowSeparatorTint(Color("border2"))
            }
            if !finished.isEmpty {
                Section {
                    ForEach(finished, id: \.id) { row in WorkspaceRowLink(scope: scope, row: row) }
                } header: {
                    Text("Recently finished").font(.subheadline).foregroundStyle(ZerosColor.secondary).textCase(nil)
                }
                .listRowBackground(ZerosColor.canvas)
                .listRowSeparatorTint(Color("border2"))
            }
        }
        .overlay {
            if rows.isEmpty && finished.isEmpty {
                if page?.failed == true {
                    WorkspacesUnavailable(online: scope.chats.online) { await store.load(filter: filter) }
                } else if empty {
                    ContentUnavailableView { Label { Text(emptyTitle) } icon: { emptyIcon } }
                }
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(ZerosColor.canvas)
        .tint(ZerosColor.ink)
        .refreshable { await store.load(filter: filter) }
        .onScrollGeometryChange(for: Bool.self) { geometry in
            geometry.contentOffset.y + geometry.contentInsets.top > 30
        } action: { _, hidden in
            headingHidden = hidden
        }
        // A change in the View menu made here asks for what the list now shows.
        .task(id: filter) {
            await store.viewRestored()
            if store.page(filter) == nil { await store.load(filter: filter) }
        }
        .safeAreaInset(edge: .top) {
            if let notice = StaleNotice.of(page, online: scope.chats.online) {
                StaleBanner(notice: notice, chats: scope.chats) { await store.load(filter: filter) }
            }
        }
        .navigationTitle(titleText)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            // The board's heading sits under the bar in the list; the bar names the list once it scrolls away.
            ToolbarItem(placement: .principal) {
                Text(verbatim: titleText).font(.headline).foregroundStyle(ZerosColor.ink)
                    .opacity(headingHidden ? 1 : 0)
                    .accessibilityHidden(!headingHidden)
            }
            if !empty {
                ToolbarItem(placement: .topBarTrailing) { WorkspaceViewMenu(store: store) }
                // As on the board: the list's own way to start a workspace, beside the View menu.
                if list != .archived, let newWorkspace {
                    ToolbarSpacer(.fixed, placement: .topBarTrailing)
                    ToolbarItem(placement: .topBarTrailing) {
                        Button(action: newWorkspace) { Label("New Workspace", image: "lucide-square-pen") }
                            .accessibilityIdentifier("list-new-workspace")
                    }
                }
            }
        }
        .safeAreaInset(edge: .bottom) {
            VStack(alignment: .leading, spacing: 8) {
                if page?.value?.nextCursor != nil && page?.failed != true {
                    LoadMoreButton { await store.load(next: true, filter: filter) }.padding(.horizontal)
                }
                if list == .archived {
                    QuietBar(text: "Archived", image: "lucide-archive")
                } else if let newWorkspace {
                    HomeComposer(action: newWorkspace, dictate: dictate)
                }
            }
        }
    }

    private var repositoryID: String? {
        if case .repository(let repository) = list { return repository }
        return nil
    }

    private var titleText: String {
        switch list {
        case .status(let status): status.titleText
        case .repository(let repository): repository.repositoryName
        case .archived: String(localized: "Archived")
        }
    }

    private var title: Text { Text(verbatim: titleText) }

    private var emptyTitle: LocalizedStringKey {
        switch list {
        case .status(let status): status.emptyTitle
        case .repository: "No workspaces"
        case .archived: "Nothing archived"
        }
    }

    @ViewBuilder private var emptyIcon: some View {
        switch list {
        case .archived: Image("lucide-archive")
        case .repository, .status(.all): DomainGlyph.workspaces.image
        case .status: Image("lucide-circle-check")
        }
    }

    private func sections(_ rows: [CloudWorkspaceDocument]) -> [RowGroup<CloudWorkspaceDocument>] {
        RowGroups.sections(rows, by: store.view.grouping, facts: { row in
            RowFacts(status: store.status(of: row), archived: list != .archived && row.archivedAt != nil,
                     pullRequest: row.pullRequest, updated: row.activityDate)
        }, now: .now)
    }
}

/// The board's list title: a heading at the top of the list, under the bar, with the repository's logo in a
/// repository's own list.
private struct ListHeading: View {
    let title: Text
    let repository: String?

    var body: some View {
        HStack(spacing: 10) {
            if let repository { RepositoryLogo(repository: repository) }
            title.font(.title2.bold()).foregroundStyle(ZerosColor.ink)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
        .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 8, trailing: 16))
        .listRowSeparator(.hidden)
        .listRowBackground(ZerosColor.canvas)
    }
}

/// The board's first read: the rows' shapes in place, pulsing gently, until the list arrives. One element for
/// VoiceOver says it is loading; the shapes themselves are hidden from it.
struct LoadingRows: View {
    var count = 3
    /// Off where another element already says it is loading.
    var spoken = true

    var body: some View {
        ForEach(0..<count, id: \.self) { index in
            PlaceholderRow(width: [120, 96, 140][index % 3])
                .listRowBackground(ZerosColor.canvas)
                .listRowSeparatorTint(Color("border2"))
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Loading workspaces")
                .accessibilityHidden(!spoken || index != 0)
        }
    }
}

private struct PlaceholderRow: View {
    let width: CGFloat

    var body: some View {
        HStack(spacing: 12) {
            PlaceholderShape().frame(width: 20, height: 20)
            PlaceholderShape().frame(width: width, height: 12)
            Spacer()
            PlaceholderShape().frame(width: 28, height: 10)
        }
        .frame(minHeight: 44)
    }
}

/// A placeholder shape that pulses gently, and holds still with Reduce Motion.
struct PlaceholderShape: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var dim = false

    var body: some View {
        RoundedRectangle(cornerRadius: 6)
            .fill(Color("bg3"))
            .opacity(dim ? 0.55 : 1)
            .onAppear {
                guard !reduceMotion else { return }
                withAnimation(.easeInOut(duration: 1).repeatForever(autoreverses: true)) { dim = true }
            }
            .accessibilityHidden(true)
    }
}

/// The board's repository chips under a list's title: All, then each repository the list shows.
struct RepositoryChips: View {
    let repositories: [String]
    let chosen: String?
    let pick: (String?) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            GlassEffectContainer {
                HStack(spacing: 4) {
                    chip(String(localized: "All"), repository: nil, id: "chip-all")
                    ForEach(repositories, id: \.self) { repository in
                        chip(repository.repositoryName, repository: repository, id: "chip-" + repository)
                    }
                }
            }
            .padding(.vertical, 4)
        }
        .scrollClipDisabled()
    }

    @ViewBuilder private func chip(_ title: String, repository: String?, id: String) -> some View {
        let selected = repository == chosen
        let button = Button { pick(repository) } label: {
            Text(verbatim: title).font(.subheadline).lineLimit(1).fixedSize()
                .frame(minHeight: 28)
        }
        .accessibilityIdentifier(id)
        .accessibilityAddTraits(selected ? .isSelected : [])
        if selected {
            button.buttonStyle(.glass).foregroundStyle(ZerosColor.ink)
        } else {
            button.buttonStyle(.borderless).foregroundStyle(ZerosColor.secondary)
                .padding(.horizontal, 12).frame(minHeight: 44).contentShape(.rect)
        }
    }
}

extension AccountStreamLiveState {
    /// A turn that Stop can end.
    var isRunning: Bool { self == .queued || self == .working || self == .waiting }
}

/// A workspace row as in the Mac sidebar: the repository's logo, live work in its place, and the status on the line below.
struct WorkspaceRowLink: View {
    let scope: OrganizationStores
    let row: CloudWorkspaceDocument
    /// Set where the row can't push, as in the search sheet: the row becomes a button that does this instead.
    var action: (() -> Void)? = nil
    /// In a repository's own list every row shares the logo, so the row leads with its status instead.
    var leadsWithStatus = false
    /// In the Archived list every row is archived, so the row says what else is true of it.
    var inArchive = false
    @Environment(\.accessibilityDifferentiateWithoutColor) private var withoutColour

    var body: some View {
        Group {
            if let action {
                Button(action: action) { label }.buttonStyle(.plain)
            } else {
                // No chevron, as on the board: the time sits at the row's end.
                NavigationLink(value: Route.workspace(scope.key.workspace(row.id))) { label }
                    .navigationLinkIndicatorVisibility(.hidden)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityValue(spokenValue)
        .accessibilityIdentifier("workspace-" + row.id)
    }

    private var view: WorkspaceView { scope.workspaces.view }

    private var state: RowState {
        let store = scope.workspaces
        return .of(machineFailed: row.machineFailed, setupFailed: row.setupFailed,
                   waiting: store.live[row.id.lowercased()]?.values.contains(.waiting) == true,
                   status: store.status(of: row), pullRequest: view.showPullRequests ? row.pullRequest : nil,
                   archived: !inArchive && row.archivedAt != nil, asleep: row.asleep)
    }

    /// With Differentiate Without Colour every row leads with its state's own shape, as on the Accessibility board.
    private var statusLead: Bool { leadsWithStatus || withoutColour }

    /// What VoiceOver adds after the title: the state when compact rows hide it, and the age in words ("3m" would read
    /// as metres).
    private var spokenValue: Text {
        let age = view.showLastUpdated ? row.activityDate.map { Text($0, format: .relative(presentation: .named)) } : nil
        switch (view.compact, age) {
        case (true, let age?): return Text("\(detail(state)), \(age)")
        case (true, nil): return detail(state)
        case (false, let age?): return age
        case (false, nil): return Text(verbatim: "")
        }
    }

    private var label: some View {
        let current = state
        return HStack(spacing: 12) {
            lead(current)
            VStack(alignment: .leading, spacing: 2) {
                Text(row.title ?? row.name).font(.body).foregroundStyle(ZerosColor.ink)
                if !view.compact {
                    detail(current).font(.subheadline).foregroundStyle(ZerosColor.secondary)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            if view.showLastUpdated, let date = row.activityDate {
                // VoiceOver hears the age as words on the row instead; a label longer than the shown text is what the
                // audit calls clipped.
                Text(verbatim: RowAge.text(date))
                    .font(.footnote).foregroundStyle(ZerosColor.secondary)
                    .accessibilityHidden(true)
            }
        }
        .padding(.vertical, view.compact ? 0 : 2)
        .contentShape(.rect)
    }

    @ViewBuilder private func lead(_ state: RowState) -> some View {
        if state == .working {
            RunStream(seed: row.id)
        } else if statusLead {
            StateGlyph(state: state, shapes: withoutColour)
        } else {
            RepositoryLogo(repository: row.repository)
                .overlay(alignment: .topTrailing) {
                    if let tone = state.cornerTone {
                        Circle().fill(tone)
                            .frame(width: 8, height: 8)
                            .padding(1.5)
                            .background(ZerosColor.canvas, in: .circle)
                            .offset(x: 3, y: -3)
                    }
                }
        }
    }

    /// The board's second line: the state in its tone, then what follows it. A repository's own list names the branch,
    /// not the repository it already shows.
    private func detail(_ state: RowState) -> Text {
        let branch = Text(verbatim: row.branch).monospaced()
        switch state {
        case .failed: return Text("Failed").foregroundStyle(Color("red-text"))
        case .setupFailed: return Text("Setup failed").foregroundStyle(Color("red-text"))
        case .needsYou: return Text("Needs you").foregroundStyle(Color("orange-text"))
        case .working: return leadsWithStatus ? Text("\(branch) · Working") : Text("Working")
        case .finished: return Text("Finished")
        case .pullRequest(let pull):
            // Beside the logo the state word carries the colour; after a pull request glyph the glyph does. Without
            // colour cues the row leads with a shape, and the words take its tone, as on the Accessibility board.
            if !statusLead { return Text(pull.shortTitle).foregroundStyle(pull.tone) }
            return withoutColour ? Text(pull.rowTitle).foregroundStyle(pull.glyphTone) : Text(pull.rowTitle)
        case .archived: return Text("Archived")
        case .asleep: return Text("Asleep")
        case .idle:
            return leadsWithStatus ? branch : Text(verbatim: row.repository.repositoryName + " · " + row.branch)
        }
    }
}

extension RowState {
    /// The dot on the logo's corner, as on the Working board: questions orange, failures red, an open pull request violet.
    var cornerTone: Color? {
        switch self {
        case .failed, .setupFailed: Color("red-text")
        case .needsYou, .finished: Color("orange-text")
        case .pullRequest(.open): Color("violet-text")
        default: nil
        }
    }
}

extension PullRequestState {
    /// Beside the repository's logo, as on the Working board.
    var shortTitle: LocalizedStringKey {
        switch self {
        case .open: "Open"
        case .draft: "Draft"
        case .merged: "Merged"
        case .closed: "Closed"
        }
    }

    /// After the pull request glyph, as in a repository's own list.
    var rowTitle: LocalizedStringKey {
        switch self {
        case .open: "PR open"
        case .draft: "Draft PR"
        case .merged: "PR merged"
        case .closed: "PR closed"
        }
    }

    var tone: Color {
        switch self {
        case .open: Color("green-text")
        case .draft: ZerosColor.secondary
        case .merged: Color("violet-text")
        case .closed: Color("red-text")
        }
    }

    /// A pull request glyph's colour: violet while open, as on the repository board.
    var glyphTone: Color { self == .open ? Color("violet-text") : tone }

    var glyph: DomainGlyph {
        switch self {
        case .open: .prOpen
        case .draft: .prDraft
        case .merged: .prMerged
        case .closed: .prClosed
        }
    }
}

/// A row's state at its start, where a repository's own list has no logo to mark: a dot in the state's colour, the
/// pull request's glyph, a moon while asleep. With Differentiate Without Colour each state has its own shape.
struct StateGlyph: View {
    let state: RowState
    var shapes = false

    var body: some View {
        Group {
            switch state {
            case .failed, .setupFailed:
                if shapes { glyph(Image("lucide-circle-x"), Color("red-text")) } else { StatusDot(color: Color("red-text")) }
            case .needsYou:
                if shapes { glyph(Image("lucide-circle-question-mark"), Color("orange-text")) }
                else { StatusDot(color: Color("orange-text")) }
            case .finished:
                if shapes { glyph(Image("lucide-circle-dot"), Color("orange-text")) } else { StatusDot(color: Color("orange-text")) }
            case .working: RunStream()
            case .pullRequest(let pull):
                if shapes && pull == .open { glyph(Image("lucide-circle-check"), pull.glyphTone) }
                else { glyph(pull.glyph.image, pull.glyphTone) }
            case .archived: glyph(Image("lucide-archive"), ZerosColor.secondary)
            case .asleep: glyph(Image("lucide-moon"), ZerosColor.secondary)
            case .idle:
                if shapes { glyph(Image("lucide-circle"), ZerosColor.secondary) } else { StatusDot(color: ZerosColor.quiet) }
            }
        }
        .accessibilityHidden(true)
    }

    private func glyph(_ image: Image, _ tone: Color) -> some View {
        image.font(.subheadline).foregroundStyle(tone).frame(width: 20, height: 20)
    }
}

/// Until the server sends the Mac's repository logo (Decision 17), rows show the repository's initial on a tile,
/// as the Mac does for a repository without one.
struct RepositoryLogo: View {
    let repository: String
    @ScaledMetric private var side: Double
    /// The large tile at the top of a new workspace's session, as on the New workspace board.
    private var large: Bool

    init(repository: String, side: Double = 20) {
        self.repository = repository
        large = side > 28
        _side = ScaledMetric(wrappedValue: side, relativeTo: side > 28 ? .title3 : .caption)
    }

    var body: some View {
        Text(verbatim: repository.repositoryName.first.map { String($0).lowercased() } ?? "·")
            .font(.system(large ? .title3 : .caption, design: .rounded, weight: .semibold))
            .foregroundStyle(ZerosColor.canvas)
            .frame(width: side, height: side)
            .background(ZerosColor.ink, in: .rect(cornerRadius: large ? 8 : 5))
            .accessibilityHidden(true)
    }
}

struct StatusDot: View {
    let color: Color

    var body: some View {
        Circle().fill(color).frame(width: 8, height: 8).frame(width: 20, height: 20).accessibilityHidden(true)
    }
}

/// The Mac's Run stream: an agent at work.
struct RunStream: View {
    var seed = "working"

    var body: some View {
        PuzzleGlyph(seed: seed, working: true, style: .stream)
            .frame(width: 20, height: 20)
            .accessibilityElement()
            .accessibilityLabel("Working")
    }
}

/// One quiet line where the composer sits when this place can't be written to.
struct QuietBar: View {
    let text: LocalizedStringKey
    /// A Lucide icon, small and quiet like the words, as on the Send board.
    let image: String

    var body: some View {
        Label { Text(text) } icon: { Image(image) }
            .font(.subheadline)
            .foregroundStyle(ZerosColor.secondary)
            .frame(maxWidth: .infinity, minHeight: 52)
            .glassEffect(.regular, in: .capsule)
            .padding(.horizontal, 14)
            .padding(.bottom, 8)
            .accessibilityElement(children: .combine)
    }
}

/// What a list says above a copy it couldn't bring up to date, with the time that copy was read.
nonisolated enum StaleNotice: Equatable {
    case offline(Date), refreshFailed(Date)

    var isOffline: Bool {
        if case .offline = self { return true }
        return false
    }

    /// Nothing until there is a copy to show; a read that failed with nothing to show has its own screen.
    @MainActor static func of(_ page: Resource<WorkspacePage>?, online: Bool) -> StaleNotice? {
        guard let saved = page?.value?.confirmedAt else { return nil }
        if !online { return .offline(saved) }
        return page?.failed == true ? .refreshFailed(saved) : nil
    }
}

/// One line above the list, in the app's one notice style: a neutral capsule, with tone only on the icon.
struct StaleBanner: View {
    let notice: StaleNotice
    let chats: ChatRegistry
    let retry: () async -> Void

    var body: some View {
        HStack(spacing: 8) {
            switch notice {
            case .offline(let saved):
                Label {
                    Text("Offline · saved \(saved, format: .dateTime.hour().minute())")
                } icon: {
                    Image(systemName: "wifi.slash")
                }
                .foregroundStyle(ZerosColor.secondary)
            case .refreshFailed(let saved):
                Label {
                    Text("Couldn’t refresh · saved \(saved, format: .dateTime.hour().minute())")
                } icon: {
                    Image(systemName: "exclamationmark.circle").foregroundStyle(.orange)
                }
                Button("Retry") { Task { await retry() } }
                    .fontWeight(.semibold)
                    .frame(minWidth: 44, minHeight: 44)
            }
        }
        .font(.subheadline)
        .padding(.horizontal, 16)
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .glassEffect(.regular, in: .capsule)
        .padding(.horizontal, 14)
        .padding(.bottom, 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("stale-notice")
        .onChange(of: notice.isOffline, initial: true) { _, offline in
            // Spoken as the toast appears, without moving focus (Accessibility board): also when a Couldn't refresh
            // toast turns into it, and once while the phone stays offline.
            if offline, chats.claimOfflineAnnouncement() {
                AccessibilityNotification.Announcement(String(localized: "Offline. Showing saved copy.")).post()
            }
        }
    }
}

/// A list with nothing to show because its read failed: offline says so, anything else offers a retry.
struct WorkspacesUnavailable: View {
    let online: Bool
    let retry: () async -> Void

    var body: some View {
        ContentUnavailableView {
            if online {
                Label { Text("Couldn’t load workspaces") } icon: { Image("lucide-circle-alert") }
            } else {
                Label { Text("You’re offline") } icon: { Image("lucide-wifi-off") }
            }
        } description: {
            Text(online ? "Your work isn’t affected." : "Connect to load workspaces.")
        } actions: {
            Button("Try again") { Task { await retry() } }.buttonStyle(.glass)
        }
    }
}

struct LoadMoreButton: View {
    let load: () async -> Void

    var body: some View {
        Button("Load more") { Task { await load() } }
            .buttonStyle(.glass)
            .tint(Color(uiColor: .label))
    }
}

/// A row's age as the boards write it: "now", "3m", "5h", "2d", then the date.
nonisolated enum RowAge {
    static func text(_ date: Date, now: Date = Date()) -> String {
        let seconds = max(0, now.timeIntervalSince(date))
        switch seconds {
        case ..<60: return String(localized: "now")
        case ..<3600: return "\(Int(seconds / 60))m"
        case ..<86_400: return "\(Int(seconds / 3600))h"
        case ..<(7 * 86_400): return "\(Int(seconds / 86_400))d"
        default: return date.formatted(.dateTime.day().month(.abbreviated))
        }
    }
}
