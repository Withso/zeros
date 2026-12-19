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
        // As on the board, an empty list keeps only its title and Back: there is nothing to group or add to here. Later
        // pages load on their own, so a list is empty only once its last page is in.
        let empty = all.isEmpty && finishedAll.isEmpty && page?.value != nil && page?.value?.nextCursor == nil
        List {
            ListHeading(title: title, repository: isRepository ? repositoryID : nil)
            // The board's one notice sits under the title, where the rows start.
            if let notice = StaleNotice.of(page, online: scope.chats.online) {
                StaleBanner(notice: notice, chats: scope.chats) { await store.load(filter: filter) }
                    .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 8, trailing: 16))
                    .listRowSeparator(.hidden)
                    .listRowBackground(ZerosColor.canvas)
            }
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
                Text(emptyTitle).font(.subheadline).foregroundStyle(ZerosColor.quiet)
                    .listRowInsets(EdgeInsets(top: 8, leading: 20, bottom: 8, trailing: 20))
                    .listRowBackground(ZerosColor.canvas)
                    .listRowSeparator(.hidden)
            }
            ForEach(sections(rows), id: \.key) { section in
                Section {
                    ForEach(section.rows, id: \.id) { row in
                        WorkspaceRowLink(scope: scope, row: row, leadsWithStatus: isRepository, inArchive: list == .archived)
                            .swipeActions(edge: .trailing) { stopAction(row) }
                            .boardRow(last: row.id == section.rows.last?.id)
                    }
                } header: {
                    if let title = section.key.title { BoardSectionTitle(verbatim: title, bottom: 4) }
                }
            }
            if !finished.isEmpty {
                Section {
                    ForEach(finished, id: \.id) { row in
                        WorkspaceRowLink(scope: scope, row: row)
                            .boardRow(last: row.id == finished.last?.id)
                    }
                } header: {
                    BoardSectionTitle(title: "Recently finished", bottom: 4)
                }
            }
            // The next page loads as the list's end comes into view; the boards have no button for it. A read that
            // failed says so once, in the notice under the title, whose Retry reads the list again.
            if let read = page?.value, let cursor = read.nextCursor, page?.failed != true {
                NextPageRow(cursor: cursor, read: read.confirmedAt) { await store.load(next: true, filter: filter) }
            }
        }
        .overlay {
            if rows.isEmpty && finished.isEmpty {
                if page?.failed == true {
                    WorkspacesUnavailable(online: scope.chats.online) { await store.load(filter: filter) }
                } else if empty {
                    BoardEmptyState(title: emptyTitle) { emptyIcon }
                }
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(ZerosColor.canvas)
        .tint(ZerosColor.ink)
        .refreshable { await store.load(filter: filter) }
        .headingTitle(titleText)
        // A change in the View menu made here asks for what the list now shows.
        .task(id: filter) {
            await store.viewRestored()
            if store.page(filter) == nil { await store.load(filter: filter) }
        }
        .toolbar {
            if !empty {
                ToolbarItem(placement: .topBarTrailing) { WorkspaceViewMenu(store: store) }
                // As on the Working board: the list's own way to start a workspace, beside the View menu. A
                // repository's own list has only the View menu, as on its board.
                if list != .archived, !isRepository, let newWorkspace {
                    ToolbarSpacer(.fixed, placement: .topBarTrailing)
                    ToolbarItem(placement: .topBarTrailing) {
                        Button(action: newWorkspace) { Label("New Workspace", image: "lucide-square-pen") }
                            .accessibilityIdentifier("list-new-workspace")
                    }
                }
            }
        }
        .boardBottomBar {
            if list == .archived {
                QuietBar(text: "Archived", image: "lucide-archive")
            } else if let newWorkspace {
                HomeComposer(action: newWorkspace, dictate: dictate)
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

    /// The board's 29pt quiet icon above the line.
    @ViewBuilder private var emptyIcon: some View {
        switch list {
        case .archived: Image("lucide-archive").font(.system(size: 29))
        case .repository, .status(.all): DomainGlyph.workspaces.image.resizable().scaledToFit().frame(width: 29, height: 29)
        case .status: Image("lucide-circle-check").font(.system(size: 29))
        }
    }

    private func sections(_ rows: [CloudWorkspaceDocument]) -> [RowGroup<CloudWorkspaceDocument>] {
        RowGroups.sections(rows, by: store.view.grouping, facts: { row in
            RowFacts(status: store.status(of: row), archived: list != .archived && row.archivedAt != nil,
                     pullRequest: row.pullRequest, updated: row.activityDate)
        }, now: .now)
    }
}

/// The board's list title: a 22pt heading at the top of the list, under the bar, with the repository's tile in a
/// repository's own list.
private struct ListHeading: View {
    let title: Text
    let repository: String?

    var body: some View {
        HStack(spacing: 10) {
            if let repository { RepositoryLogo(repository: repository, side: 26) }
            title.font(.title2.bold()).foregroundStyle(ZerosColor.ink)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
        .listRowInsets(EdgeInsets(top: 14, leading: 20, bottom: 14, trailing: 20))
        .listRowSeparator(.hidden)
        .listRowBackground(ZerosColor.canvas)
    }
}

/// The list's end while more pages wait: it reads the next one as it comes into view.
private struct NextPageRow: View {
    let cursor: String
    /// When the list was read. A read of the first page can land while this row's read waits for it, or replace that
    /// read, and still name the same cursor: the row asks again for each read, so its spinner never waits on nothing.
    let read: Date
    let load: () async -> Void

    private struct Ask: Equatable {
        let cursor: String
        let read: Date
    }

    var body: some View {
        ProgressView()
            .frame(maxWidth: .infinity, minHeight: 44)
            .accessibilityLabel("Loading more")
            .accessibilityIdentifier("load-more")
            .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
            .listRowSeparator(.hidden)
            .listRowBackground(ZerosColor.canvas)
            // Each page's cursor reads once per read of the list as the row comes into view. The read isn't tied to
            // the row, so scrolling away doesn't cancel it.
            .task(id: Ask(cursor: cursor, read: read)) { await Task { await load() }.value }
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
                .boardRow(last: index == count - 1, vertical: 12)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Loading workspaces")
                .accessibilityHidden(!spoken || index != 0)
        }
    }
}

private struct PlaceholderRow: View {
    let width: CGFloat

    var body: some View {
        HStack(spacing: 14) {
            PlaceholderShape().frame(width: 22, height: 22)
            PlaceholderShape().frame(width: width, height: 12)
            Spacer()
            PlaceholderShape().frame(width: 28, height: 10)
        }
        .frame(minHeight: 46)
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

/// The board's repository chips under a list's title: All, then each repository the list shows. The chosen one sits
/// on a light fill; each keeps a 44pt target around its 40pt chip.
struct RepositoryChips: View {
    let repositories: [String]
    let chosen: String?
    let pick: (String?) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 4) {
                chip(String(localized: "All"), repository: nil, id: "chip-all")
                ForEach(repositories, id: \.self) { repository in
                    chip(repository.repositoryName, repository: repository, id: "chip-" + repository)
                }
            }
        }
        .scrollClipDisabled()
    }

    private func chip(_ title: String, repository: String?, id: String) -> some View {
        let selected = repository == chosen
        return Button { pick(repository) } label: {
            Text(verbatim: title).font(.callout).lineLimit(1).fixedSize()
                .foregroundStyle(selected ? ZerosColor.ink : ZerosColor.secondary)
                .padding(.horizontal, 14)
                .frame(minHeight: 44)
                .background {
                    if selected { Capsule().fill(ZerosColor.ink.opacity(0.12)).padding(.vertical, 2) }
                }
                .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(id)
        .accessibilityAddTraits(selected ? .isSelected : [])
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
        return HStack(spacing: 14) {
            lead(current)
            VStack(alignment: .leading, spacing: 3) {
                Text(row.title ?? row.name).font(.body).foregroundStyle(ZerosColor.ink)
                if !view.compact {
                    detail(current).font(.subheadline).foregroundStyle(ZerosColor.quiet)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            if view.showLastUpdated, let date = row.activityDate {
                // VoiceOver hears the age as words on the row instead; a label longer than the shown text is what the
                // audit calls clipped.
                Text(verbatim: RowAge.text(date))
                    .font(.subheadline).foregroundStyle(ZerosColor.quiet)
                    .accessibilityHidden(true)
            }
        }
        .padding(.vertical, view.compact ? 0 : 12)
        .contentShape(.rect)
    }

    @ViewBuilder private func lead(_ state: RowState) -> some View {
        if state == .working {
            // The board's Run stream: in ink on a faint tile beside other rows' logos, bare in a repository's own list.
            if statusLead {
                RunStream(seed: row.id, tint: ZerosColor.ink, side: 16.5).frame(width: 24, height: 22)
            } else {
                RunStream(seed: row.id, tint: ZerosColor.ink, side: 16.5)
                    .frame(width: 22, height: 22)
                    .background(ZerosColor.ink.opacity(0.06), in: .rect(cornerRadius: 6.2))
            }
        } else if statusLead {
            StateGlyph(state: state, shapes: withoutColour).frame(width: 24, height: 22)
        } else {
            RepositoryLogo(repository: row.repository)
                .overlay(alignment: .bottomTrailing) {
                    // The state's dot on the logo's corner, ringed in the canvas, as on the Working board. It sits 2pt
                    // further out than the board's so it doesn't cover the letter: over it, the letter failed the
                    // contrast audit.
                    if let tone = state.cornerTone {
                        Circle().fill(tone)
                            .frame(width: 10, height: 10)
                            .padding(2)
                            .background(ZerosColor.canvas, in: .circle)
                            .offset(x: 5, y: 5)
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
                if shapes { glyph(Image("lucide-circle-x"), Color("red-text")) } else { StatusDot(color: Color("red-text"), size: 11) }
            case .needsYou:
                if shapes { glyph(Image("lucide-circle-question-mark"), Color("orange-text")) }
                else { StatusDot(color: Color("orange-text"), size: 11) }
            case .finished:
                if shapes { glyph(Image("lucide-circle-dot"), Color("orange-text")) }
                else { StatusDot(color: Color("orange-text"), size: 11) }
            case .working: RunStream(tint: ZerosColor.ink, side: 16.5)
            case .pullRequest(let pull):
                if shapes && pull == .open { glyph(Image("lucide-circle-check"), pull.glyphTone) }
                else { glyph(pull.glyph.image, pull.glyphTone, large: true) }
            case .archived: glyph(Image("lucide-archive"), ZerosColor.quiet)
            case .asleep: glyph(Image("lucide-moon"), ZerosColor.quiet)
            case .idle:
                if shapes { glyph(Image("lucide-circle"), ZerosColor.secondary) } else { StatusDot(color: Color("bg5"), size: 11) }
            }
        }
        .accessibilityHidden(true)
    }

    /// The board's glyphs: the pull request's at 18pt, the others at 15pt.
    private func glyph(_ image: Image, _ tone: Color, large: Bool = false) -> some View {
        image.resizable().scaledToFit().foregroundStyle(tone)
            .frame(width: large ? 18 : 15, height: large ? 18 : 15)
            .frame(width: 22, height: 22)
    }
}

/// Until the server sends the Mac's repository logo (Decision 17), rows show the repository's initial on a tile,
/// as the Mac does for a repository without one: 22pt in rows, 26pt beside a list's title, 16pt in the New workspace
/// chip, 36pt atop a new session. The letter and corners keep the board's proportions at every size.
struct RepositoryLogo: View {
    let repository: String
    @ScaledMetric private var side: Double

    init(repository: String, side: Double = 22) {
        self.repository = repository
        _side = ScaledMetric(wrappedValue: side, relativeTo: side > 28 ? .title3 : .caption)
    }

    var body: some View {
        // The letter keeps its own size inside the tile: the accessibility audit judges its contrast over its frame, and
        // a state dot on the tile's corner then stays outside it.
        ZerosColor.ink
            .clipShape(.rect(cornerRadius: side * 0.28))
            .frame(width: side, height: side)
            .overlay {
                Text(verbatim: repository.repositoryName.first.map { String($0).lowercased() } ?? "·")
                    .font(.system(size: side * 0.55, weight: .bold, design: .rounded))
                    .foregroundStyle(ZerosColor.canvas)
            }
            .accessibilityHidden(true)
    }
}

/// A state's dot, as on the boards: 10pt on Home's cards, 11pt leading a row.
struct StatusDot: View {
    let color: Color
    var size: CGFloat = 10

    var body: some View {
        Circle().fill(color).frame(width: size, height: size).frame(width: 20, height: 20).accessibilityHidden(true)
    }
}

/// The Mac's Run stream: an agent at work.
struct RunStream: View {
    var seed = "working"
    var tint: Color? = nil
    var side: CGFloat = 20

    var body: some View {
        PuzzleGlyph(seed: seed, working: true, style: .stream, size: side, tint: tint)
            .frame(width: side, height: side)
            .accessibilityElement()
            .accessibilityLabel("Working")
    }
}

/// One quiet line where the composer sits when this place can't be written to, as on the Send board: a 52pt glass
/// bar with a small quiet icon and the word.
struct QuietBar: View {
    let text: LocalizedStringKey
    /// A Lucide icon, small and quiet like the words, as on the Send board.
    let image: String

    var body: some View {
        HStack(spacing: 8) {
            Image(image).font(.footnote).foregroundStyle(ZerosColor.quiet).accessibilityHidden(true)
            Text(text).font(.subheadline).foregroundStyle(ZerosColor.secondary)
        }
        .padding(.horizontal, 18)
        .frame(maxWidth: .infinity, minHeight: 52)
        .glassEffect(.regular, in: .capsule)
        .padding(.horizontal, 14)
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

/// One line under the title, in the app's one notice style: a quiet capsule with tone only on the icon.
struct StaleBanner: View {
    let notice: StaleNotice
    let chats: ChatRegistry
    let retry: () async -> Void

    var body: some View {
        Group {
            switch notice {
            case .offline(let saved):
                NoticeCapsule(icon: "lucide-wifi-off") {
                    Text("Offline · saved \(saved, format: .dateTime.hour().minute())")
                }
            case .refreshFailed(let saved):
                NoticeCapsule(icon: "lucide-triangle-alert", tone: Color("yellow-text"), actionTitle: "Retry",
                              action: { Task { await retry() } }) {
                    Text("Couldn’t refresh · saved \(saved, format: .dateTime.hour().minute())")
                }
            }
        }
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
        BoardEmptyState(title: online ? "Couldn’t load workspaces" : "You’re offline",
                        message: online ? "Your work isn’t affected." : "Connect to load workspaces.") {
            Image(online ? "lucide-circle-alert" : "lucide-wifi-off").font(.system(size: 26))
        } actions: {
            Button { Task { await retry() } } label: {
                Text("Try again").fontWeight(.medium).frame(maxWidth: .infinity, minHeight: 32)
            }
            .buttonStyle(.glass)
            .tint(ZerosColor.ink)
        }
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
