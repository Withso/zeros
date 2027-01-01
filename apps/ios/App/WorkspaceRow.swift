import SwiftUI
import ZerosCore

/// Search's repository chips on Apple's glass: All, then each repository. The chosen one is lighter; each keeps a 44pt target
/// around its 40pt chip.
struct RepositoryChips: View {
    let repositories: [String]
    let chosen: String?
    let pick: (String?) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                chip(String(localized: "All"), repository: nil, id: "chip-all")
                ForEach(repositories, id: \.self) { repository in
                    chip(repository.repositoryName, repository: repository, id: "chip-" + repository)
                }
            }
        }
        .scrollClipDisabled()
        // The margins of the list it stands over reach it too.
        .contentMargins(.vertical, 0, for: .scrollContent)
    }

    private func chip(_ title: String, repository: String?, id: String) -> some View {
        let selected = repository == chosen
        return Button { pick(repository) } label: {
            Text(verbatim: title).font(.callout).lineLimit(1).fixedSize()
                .foregroundStyle(selected ? ZerosColor.ink : ZerosColor.secondary)
                .padding(.horizontal, 14)
                .frame(minHeight: 40)
                // The rows run through under the chips, so each one needs its own glass to stay readable.
                .glassEffect(selected ? .regular.tint(ZerosColor.ink.opacity(0.12)).interactive() : .regular.interactive(),
                             in: .capsule)
                .frame(minHeight: 44)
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

/// A workspace as in the Mac sidebar: its state's dot or the moving mark, its name, and below it what it reports, or when
/// it was last active, with its pull requests, and its project where the View menu shows it. Compact rows are one line.
struct WorkspaceRowLink: View {
    let scope: OrganizationStores
    let row: CloudWorkspaceDocument
    /// The repository's logo at the row's end, where no heading names the repository.
    var showsRepository = false
    /// Home's first row, where no heading stands above it.
    var first = false
    @Environment(\.accessibilityDifferentiateWithoutColor) private var withoutColour
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .body) private var leadWidth = 20.0
    @ScaledMetric(relativeTo: .body) private var leadHeight = 22.0

    var body: some View {
        NavigationLink(value: Route.workspace(scope.key.workspace(row.id))) { label }
        .navigationLinkIndicatorVisibility(.hidden)
        .accessibilityElement(children: .combine)
        .accessibilityValue(spokenValue)
        .accessibilityIdentifier("workspace-" + row.id)
        .listRowInsets(EdgeInsets())
        .listRowSeparator(.hidden)
        .listRowBackground(ZerosColor.canvas)
    }

    private var view: WorkspaceView { scope.workspaces.view }
    private var marks: [PullRequestMark] { row.pullRequests }

    private var state: RowState {
        let store = scope.workspaces
        return .of(machineFailed: row.machineFailed, setupFailed: row.setupFailed,
                   waiting: store.live[row.id.lowercased()]?.values.contains(.waiting) == true,
                   status: store.status(of: row), archived: row.archivedAt != nil, asleep: row.asleep)
    }

    /// Side by side; one under the other at the accessibility text sizes, where they no longer fit on a line.
    private func line(spacing: CGFloat) -> AnyLayout {
        typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
            : AnyLayout(HStackLayout(spacing: spacing))
    }

    private var label: some View {
        let state = state, inLine = line(spacing: 12)
        return HStack(spacing: view.compact ? 12 : 10) {
            HStack(alignment: view.compact ? .center : .top, spacing: 10) {
                RowLead(id: row.id, state: state, shapes: withoutColour).frame(width: leadWidth, height: leadHeight)
                if view.compact {
                    inLine {
                        name(state).frame(maxWidth: .infinity, alignment: .leading)
                        PullRequestMarks(marks: marks, size: 15, spacing: 8)
                        if !state.speaks, let date = row.activityDate {
                            // Spoken in words instead: "3m" would read as metres.
                            TimelineView(.everyMinute) { Text(verbatim: RowAge.text(date, now: $0.date)) }
                                .font(.subheadline).monospacedDigit().foregroundStyle(ZerosColor.quiet)
                                .frame(minWidth: 26, alignment: .trailing)
                                .accessibilityHidden(true)
                        }
                    }
                } else {
                    VStack(alignment: .leading, spacing: 2) {
                        name(state)
                        details(state)
                        if view.showProjectName {
                            Text(verbatim: row.project?.name ?? row.repository.repositoryName)
                                .font(.subheadline).foregroundStyle(ZerosColor.quiet)
                                .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                                .boardLine()
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            if showsRepository { RepositoryLogo(repository: row.repository, side: 18) }
        }
        .padding(.leading, 14).padding(.trailing, 20).padding(.vertical, view.compact ? 0 : 9)
        .frame(minHeight: 44)
        .homeFirstRow(first)
        .contentShape(.rect)
    }

    private func name(_ state: RowState) -> some View {
        HStack(spacing: 6) {
            Text(verbatim: row.title ?? row.name).font(.body)
                .foregroundStyle(state == .archived ? ZerosColor.quiet : ZerosColor.ink)
                .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
            if scope.workspaces.hasDraft(row) {
                Image("lucide-pencil").boardFont(13).foregroundStyle(ZerosColor.secondary)
                    .accessibilityHidden(true)
            }
        }
        .boardLine(.body)
    }

    private func details(_ state: RowState) -> some View {
        let inLine = line(spacing: 6)
        return inLine {
            if state == .working {
                Text(verbatim: state.word ?? "").modifier(Shimmer.row)
            } else if let word = state.word {
                Text(verbatim: word).foregroundStyle(state.tone)
            } else if let date = row.activityDate {
                TimelineView(.everyMinute) { Text(verbatim: RowAge.words(date, now: $0.date)) }
            }
            if !marks.isEmpty {
                // Drawn, not written: the contrast audit judges a written dot, even one hidden from VoiceOver.
                if !typeSize.isAccessibilitySize { Circle().frame(width: 2.5, height: 2.5).accessibilityHidden(true) }
                PullRequestMarks(marks: marks, size: 14, spacing: 9)
            }
        }
        .font(.subheadline).foregroundStyle(ZerosColor.quiet)
        .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
        .boardLine()
    }

    /// What VoiceOver adds to the words it sees: a compact row's state or age, the pull requests, and the repository.
    private var spokenValue: Text {
        var parts: [Text] = []
        if view.compact {
            if let word = state.word { parts.append(Text(verbatim: word)) }
            else if let date = row.activityDate { parts.append(Text(verbatim: RowAge.words(date))) }
        }
        parts += marks.map(\.spoken)
        if scope.workspaces.hasDraft(row) { parts.append(Text("Unsent draft")) }
        if showsRepository { parts.append(Text(verbatim: row.repository.repositoryName)) }
        return parts.dropFirst().reduce(parts.first ?? Text(verbatim: "")) { Text("\($0), \($1)") }
    }
}

/// A row's start: a dot in its state's colour, the Mac's moving mark while an agent works, a small quiet dot otherwise.
/// With Differentiate Without Colour each state has a shape of its own.
struct RowLead: View {
    let id: String
    let state: RowState
    let shapes: Bool
    @ScaledMetric(relativeTo: .body) private var mark = 20.0
    @ScaledMetric(relativeTo: .body) private var dot = 8.0
    @ScaledMetric(relativeTo: .body) private var small = 5.0

    var body: some View {
        Group {
            if state == .working {
                PuzzleGlyph(seed: id, working: true, size: mark)
            } else if shapes {
                Image(state.shape).boardFont(15, relativeTo: .body).foregroundStyle(state.tone)
            } else if state.speaks {
                Circle().fill(state.tone).frame(width: dot, height: dot)
            } else {
                Circle().fill(Color(state == .archived ? "bg4" : "bg5")).frame(width: small, height: small)
            }
        }
        .accessibilityHidden(true)
    }
}

extension RowState {
    /// The Mac sidebar's colours: orange needs you, violet is done, red failed.
    var tone: Color {
        switch self {
        case .failed, .setupFailed: Color("red-text")
        case .needsYou: Color("orange-text")
        case .finished: Color("violet-text")
        case .working, .asleep, .idle, .archived: ZerosColor.quiet
        }
    }

    var shape: String {
        switch self {
        case .failed, .setupFailed: "lucide-circle-x"
        case .needsYou: "lucide-circle-question-mark"
        case .finished: "lucide-circle-check"
        case .asleep: "lucide-moon"
        case .working, .idle: "lucide-circle"
        case .archived: "lucide-archive"
        }
    }
}

/// A row's pull requests: one mark for each state, in the state's colour, with how many there are. With Differentiate
/// Without Colour each state has a shape of its own.
private struct PullRequestMarks: View {
    let marks: [PullRequestMark]
    let size: CGFloat
    let spacing: CGFloat
    @Environment(\.accessibilityDifferentiateWithoutColor) private var withoutColour

    var body: some View {
        if !marks.isEmpty {
            HStack(spacing: spacing) {
                ForEach(marks, id: \.self) { mark in
                    HStack(spacing: 3) {
                        Image(withoutColour ? "z-pr-" + mark.state.rawValue : "lucide-git-pull-request").boardFont(size)
                        Text(mark.count.formatted()).font(.subheadline).monospacedDigit()
                    }
                    .foregroundStyle(mark.state.tone)
                }
            }
            .fixedSize()
            // The row speaks them in words.
            .accessibilityHidden(true)
        }
    }
}

extension PullRequestState {
    var tone: Color {
        switch self {
        case .open: ZerosColor.secondary
        case .draft: ZerosColor.quiet
        case .merged: Color("violet-text")
        case .closed: Color("red-text")
        }
    }
}

extension PullRequestMark {
    fileprivate var spoken: Text {
        switch state {
        case .open: Text("^[\(count) open pull request](inflect: true)")
        case .draft: Text("^[\(count) draft pull request](inflect: true)")
        case .merged: Text("^[\(count) merged pull request](inflect: true)")
        case .closed: Text("^[\(count) closed pull request](inflect: true)")
        }
    }
}

/// A list with nothing to show because its read failed.
struct WorkspacesUnavailable: View {
    let online: Bool
    let retry: () async -> Void

    var body: some View {
        QuietScreen(line: online ? "Couldn’t load your workspaces" : "You’re offline", button: "Try again") {
            Task { await retry() }
        }
    }
}

/// Opened from a list, a link or an alert after it was deleted or access ended.
struct WorkspaceGone: View {
    let leave: () -> Void

    var body: some View {
        QuietScreen(line: "This workspace is no longer available", button: "Back to Home", action: leave)
            .background(ZerosColor.canvas)
    }
}

struct StartingWorkspaceRow: View {
    let item: WorkspaceStart
    let scope: OrganizationStores
    let showsRepository: Bool
    let first: Bool
    @ScaledMetric(relativeTo: .body) private var leadWidth = 20.0
    @ScaledMetric(relativeTo: .body) private var leadHeight = 22.0

    var body: some View {
        let view = scope.workspaces.view
        NavigationLink(value: Route.starting(scope.key, item.id)) {
            HStack(alignment: view.compact ? .center : .top, spacing: 10) {
                RowLead(id: item.id, state: .working, shapes: false).frame(width: leadWidth, height: leadHeight)
                VStack(alignment: .leading, spacing: 2) {
                    Text("New workspace").font(.body).foregroundStyle(ZerosColor.ink).boardLine(.body)
                    if !view.compact {
                        Text("Setting up…").font(.subheadline).foregroundStyle(ZerosColor.quiet).boardLine()
                        if view.showProjectName {
                            Text(verbatim: item.receipt.project?.name ?? item.repository.repositoryName)
                                .font(.subheadline).foregroundStyle(ZerosColor.quiet).boardLine()
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if showsRepository { RepositoryLogo(repository: item.repository, side: 18) }
            }
            .padding(.leading, 14).padding(.trailing, 20).padding(.vertical, view.compact ? 0 : 9)
            .frame(minHeight: 44).homeFirstRow(first).contentShape(.rect)
        }
        .navigationLinkIndicatorVisibility(.hidden)
        .accessibilityElement(children: .combine)
        .accessibilityValue(view.compact ? Text("Setting up…") : Text(""))
        .accessibilityIdentifier("starting-" + item.id)
        .listRowInsets(EdgeInsets()).listRowSeparator(.hidden).listRowBackground(ZerosColor.canvas)
    }
}
