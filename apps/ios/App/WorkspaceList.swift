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
        let rows = store.documents(filter)
        switch list {
        case .status(let status): return rows.filter { status.includes(store.status(of: $0)) }
        case .repository(let repository): return rows.filter { $0.repository == repository }
        case .archived: return rows
        }
    }

    /// Under Working, the workspaces whose agent stopped within the last day, as on the board.
    private var finishedRows: [CloudWorkspaceDocument] {
        guard list == .status(.working) else { return [] }
        return ListExtras.recentlyFinished(store.documents(filter), working: { store.status(of: $0) == .working },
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

    private var grouping: WorkspaceGrouping {
        if case .repository = list, store.grouping == .repository { return .none }
        return store.grouping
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
        List {
            if !chips.isEmpty {
                RepositoryChips(repositories: chips, chosen: repository) { chosen = $0 }
                    .listRowInsets(EdgeInsets(top: 0, leading: 12, bottom: 4, trailing: 12))
                    .listRowSeparator(.hidden)
                    .listRowBackground(ZerosColor.canvas)
            }
            if rows.isEmpty && !finished.isEmpty {
                Text(emptyTitle).font(.subheadline).foregroundStyle(ZerosColor.secondary)
                    .listRowBackground(ZerosColor.canvas)
                    .listRowSeparator(.hidden)
            }
            ForEach(sections(rows), id: \.title) { section in
                Section {
                    ForEach(section.rows, id: \.id) { row in
                        WorkspaceRowLink(scope: scope, row: row, leadsWithStatus: isRepository)
                            .swipeActions(edge: .trailing) { stopAction(row) }
                    }
                } header: {
                    if let title = section.title {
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
                } else if page?.value == nil {
                    ProgressView()
                } else if page?.value?.nextCursor == nil {
                    ContentUnavailableView(emptyTitle, systemImage: list == .archived ? "archivebox" : "checkmark.circle")
                }
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(ZerosColor.canvas)
        .tint(ZerosColor.ink)
        .refreshable { await store.load(filter: filter) }
        .safeAreaInset(edge: .top) {
            if let notice = StaleNotice.of(page, online: scope.chats.online) {
                StaleBanner(notice: notice) { await store.load(filter: filter) }
            }
        }
        .navigationTitle(title)
        .toolbar {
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

    private var title: Text {
        switch list {
        case .status(let status): Text(status.title)
        case .repository(let repository): Text(repository.repositoryName)
        case .archived: Text("Archived")
        }
    }

    private var emptyTitle: LocalizedStringKey {
        switch list {
        case .status(let status): status.emptyTitle
        case .repository: "No workspaces"
        case .archived: "Nothing archived"
        }
    }

    private struct RowSection { let title: String?; let rows: [CloudWorkspaceDocument] }

    private func sections(_ rows: [CloudWorkspaceDocument]) -> [RowSection] {
        switch grouping {
        case .none: return [RowSection(title: nil, rows: rows)]
        case .repository:
            var order: [String] = [], groups: [String: [CloudWorkspaceDocument]] = [:]
            for row in rows {
                if groups[row.repository] == nil { order.append(row.repository) }
                groups[row.repository, default: []].append(row)
            }
            return order.map { RowSection(title: $0.repositoryName, rows: groups[$0] ?? []) }
        case .status:
            return WorkspaceAgentStatus.allCases.compactMap { status in
                let matching = rows.filter { store.status(of: $0) == status }
                return matching.isEmpty ? nil : RowSection(title: status.title, rows: matching)
            }
        }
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

extension WorkspaceAgentStatus {
    var title: String {
        switch self {
        case .needsYou: String(localized: "Needs you")
        case .working: String(localized: "Working")
        case .idle: String(localized: "Idle")
        }
    }
}

/// A workspace row as in the Mac sidebar: the repository's logo, live work in its place, and the status on the line below.
struct WorkspaceRowLink: View {
    let scope: OrganizationStores
    let row: CloudWorkspaceDocument
    /// Set where the row can't push, as in the search sheet: the row becomes a button that does this instead.
    var action: (() -> Void)? = nil
    /// In a repository's own list every row shares the logo, so the row leads with its status instead.
    var leadsWithStatus = false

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
        .accessibilityValue(age)
        .accessibilityIdentifier("workspace-" + row.id)
    }

    /// The row's age in words for VoiceOver, as "3 minutes ago".
    private var age: Text {
        guard let date = row.activityDate else { return Text(verbatim: "") }
        return Text(date, format: .relative(presentation: .named))
    }

    private var label: some View {
        let status = scope.workspaces.status(of: row)
        return HStack(spacing: 12) {
            lead(status)
            VStack(alignment: .leading, spacing: 2) {
                Text(row.title ?? row.name).font(.body).foregroundStyle(ZerosColor.ink)
                detail(status).font(.subheadline).foregroundStyle(ZerosColor.secondary)
            }
            .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            if let date = row.activityDate {
                // VoiceOver hears the age as words on the row instead ("3m" would read as metres); a label longer than
                // the shown text is what the audit calls clipped.
                Text(verbatim: RowAge.text(date))
                    .font(.footnote).foregroundStyle(ZerosColor.secondary)
                    .accessibilityHidden(true)
            }
        }
        .padding(.vertical, 2)
        .contentShape(.rect)
    }

    @ViewBuilder private func lead(_ status: WorkspaceAgentStatus) -> some View {
        if status == .working {
            RunStream(seed: row.id)
        } else if leadsWithStatus {
            StatusDot(color: row.machineFailed || row.setupFailed ? Color("red-text")
                      : status == .needsYou ? Color("orange-text") : ZerosColor.quiet)
        } else {
            RepositoryLogo(repository: row.repository)
                .overlay(alignment: .topTrailing) {
                    if status == .needsYou {
                        Circle().fill(row.machineFailed || row.setupFailed ? Color("red-text") : Color("orange-text"))
                            .frame(width: 8, height: 8)
                            .padding(1.5)
                            .background(ZerosColor.canvas, in: .circle)
                            .offset(x: 3, y: -3)
                    }
                }
        }
    }

    private func detail(_ status: WorkspaceAgentStatus) -> Text {
        if row.machineFailed { return Text("Failed").foregroundStyle(Color("red-text")) }
        if row.setupFailed { return Text("Setup failed").foregroundStyle(Color("red-text")) }
        let live = scope.workspaces.live[row.id.lowercased()]?.values
        if live?.contains(.waiting) == true { return Text("Needs you").foregroundStyle(Color("orange-text")) }
        switch status {
        case .working: return Text("Working")
        case .needsYou: return Text("Finished")
        case .idle:
            if row.archivedAt != nil { return Text("Archived") }
            return Text(verbatim: row.repository.repositoryName + " · " + row.branch)
        }
    }
}

/// Until the server sends the Mac's repository logo (Decision 17), rows show the repository's initial on a tile,
/// as the Mac does for a repository without one.
struct RepositoryLogo: View {
    let repository: String
    @ScaledMetric(relativeTo: .caption) private var side = 20.0

    var body: some View {
        Text(verbatim: repository.repositoryName.first.map { String($0).lowercased() } ?? "·")
            .font(.system(.caption, design: .rounded, weight: .semibold))
            .foregroundStyle(ZerosColor.canvas)
            .frame(width: side, height: side)
            .background(ZerosColor.ink, in: .rect(cornerRadius: 5))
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
    }
}

/// A list with nothing to show because its read failed: offline says so, anything else offers a retry.
struct WorkspacesUnavailable: View {
    let online: Bool
    let retry: () async -> Void

    var body: some View {
        ContentUnavailableView {
            if online {
                Label("Couldn’t load workspaces", systemImage: "exclamationmark.circle")
            } else {
                Label("You’re offline", systemImage: "wifi.slash")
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
