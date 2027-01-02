import SwiftUI
import ZerosCore

struct SessionPullRequestSheet: View {
    private static let ground = Color(uiColor: .systemGroupedBackground)
    let model: SessionModel
    @State private var path: [Route]
    @State private var detent: PresentationDetent
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var size

    private enum Route: Hashable {
        case repository(String)
        case file(String?, String)
        case activity(String?), checks(String?), description(String?), files(String?)
    }

    init(model: SessionModel, files: Bool = false) {
        self.model = model
        _path = State(initialValue: files ? [.files(nil)] : [])
        _detent = State(initialValue: files || model.work.pulls.count > 1 ? .large : .medium)
    }

    var body: some View {
        NavigationStack(path: $path) {
            summary(model.work.orderedPulls)
                .endsUnderTitle(Self.ground)
                .navigationTitle("Workspace status")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) { Button(role: .close) { dismiss() } }
                }
                .navigationDestination(for: Route.self) { route in
                    // A file has the chat's darker ground.
                    if case .file = route { destination(route) } else { destination(route).endsUnderTitle(Self.ground) }
                }
        }
        .presentationDetents([.medium, .large], selection: $detent)
        .presentationDragIndicator(.visible)
        .presentationBackground(Self.ground)
        .onChange(of: path) { if !path.isEmpty { detent = .large } }
        .onChange(of: size, initial: true) { if size.isAccessibilitySize { detent = .large } }
        .task(id: model.scope.chats.online) { await read() }
        .onChange(of: model.work.pulls.map { $0.loading ? nil : $0.reviewRevision }) {
            for pull in model.work.pulls where !pull.loading && model.scope.chats.online {
                Task { await model.work.reviews.read(pull, transport: model.store.transport, ifChanged: true) }
            }
        }
        .sessionQuestions(model, inSheet: true)
    }

    private func pull(_ name: String?) -> PullRequestWork? { model.work.pulls.first { $0.repository == name } }

    @ViewBuilder private func destination(_ route: Route) -> some View {
        switch route {
        case .repository(let name):
            if let pull = pull(name) { summary([pull]).navigationTitle(Text(verbatim: name)) }
        case .files(let name):
            SessionChangesPage(model: model, pull: pull(name))
        case .file(let name, let path):
            if let pull = pull(name) { SessionFilePage(model: model, path: path, pull: pull) }
        case .activity(let name):
            if let pull = pull(name) { SessionReviewComments(model: model, pull: pull).navigationTitle("Activity") }
        case .checks(let name):
            if let pull = pull(name) { SessionChecks(model: model, pull: pull).navigationTitle("Checks") }
        case .description(let name):
            if let pull = pull(name) {
                PullDescription(model: model, pull: pull) { path.append(.file(name, $0)) }
                    .navigationTitle("Description")
            }
        }
    }

    @ViewBuilder private func summary(_ pulls: [PullRequestWork]) -> some View {
        if let only = pulls.first, pulls.count == 1, only.stage == nil, !model.hasChanges(only) {
            if !model.scope.chats.online {
                QuietScreen(line: "You’re offline")
            } else if only.missed {
                QuietScreen(line: "Couldn’t ask GitHub", button: "Try again", busy: only.loading) { Task { await read(again: true) } }
            } else if !only.none { SessionSheetLoader() }
            else { QuietScreen(line: "No pull request yet") }
        } else {
            List {
                if !model.scope.chats.online {
                    Text("You’re offline").foregroundStyle(ZerosColor.secondary)
                }
                ForEach(pulls, id: \.repository) { pull in
                    if pulls.count > 1, let name = pull.repository {
                        Section {
                            status(pull, several: true)
                            if let number = pull.number {
                                NavigationLink(value: Route.repository(name)) {
                                    LabeledContent("Pull request") { Text(verbatim: "#\(number)") }
                                }
                                .accessibilityIdentifier("status-repository")
                            }
                            files(pull, compact: true)
                            actions(pull, inline: true)
                        } header: { SessionListHeader(title: name.split(separator: "/").last.map(String.init) ?? name) }
                    } else {
                        Section { status(pull, several: false) }
                        if let number = pull.number { details(pull, number: number) }
                        Section { files(pull, compact: false) }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .listSectionSpacing(14)
            .contentMargins(.top, 0, for: .scrollContent)
            .environment(\.defaultMinListRowHeight, 52)
            .scrollEdgeEffectStyle(.soft, for: .bottom)
            .safeAreaBar(edge: .bottom, spacing: 0) {
                if pulls.count == 1, let single = pulls.first {
                    actions(single, inline: false)
                        .padding(.horizontal, 24).padding(.vertical, 10)
                        .background {
                            // The rows fade out on their way under the button, instead of ending in an edge above it.
                            VStack(spacing: 0) {
                                LinearGradient(colors: [Self.ground.opacity(0), Self.ground], startPoint: .top, endPoint: .bottom)
                                    .frame(height: 44).allowsHitTesting(false)
                                // Takes the taps beside the button, or they would open a row that nobody sees.
                                Self.ground
                            }
                            .padding(.top, -16).ignoresSafeArea(edges: .bottom)
                        }
                }
            }
            .refreshable { await read(again: true) }
        }
    }

    @ViewBuilder private func status(_ pull: PullRequestWork, several: Bool) -> some View {
        if pull.missed && model.scope.chats.online {
            Button("Couldn’t ask GitHub. Try again") { Task { await read(again: true) } }
        }
        LabeledContent("Status") {
            if let stage = pull.stage {
                let base = model.row.map { model.base(of: pull, $0) } ?? ""
                let face = SessionPullRequestFace.of(stage, number: pull.number, base: base, checks: pull.checks,
                                                     mergeableState: pull.pull?.mergeableState)
                Text(verbatim: statusWords(pull, stage, base)).foregroundStyle(face.tone.color)
            } else if !several, let count = model.changedFiles, count > 0 {
                Text(verbatim: count == 1 ? String(localized: "1 file changed") : String(localized: "\(count) files changed"))
            } else if pull.none { Text("No pull request yet") }
            else if !pull.missed && model.scope.chats.online { Text("Asking GitHub…") }
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("pull-request-state")
    }

    private func statusWords(_ pull: PullRequestWork, _ stage: PullRequestStage, _ base: String) -> String {
        if pull.newWork { return String(localized: "Merged, new changes") }
        if stage == .blocked, pull.pull?.reviewDecision?.lowercased() == "changes_requested" { return String(localized: "Changes requested") }
        return SessionPullRequestFace.line(stage, base: base, checks: pull.checks, mergeableState: pull.pull?.mergeableState)
    }

    @ViewBuilder private func details(_ pull: PullRequestWork, number: Int) -> some View {
        Section {
            if let title = pull.pull?.title, !title.isEmpty {
                Text(verbatim: title).fixedSize(horizontal: false, vertical: true)
            }
            if let author = pull.pull?.authorLogin, !author.isEmpty {
                LabeledContent("Author") {
                    HStack(spacing: 9) {
                        Text(verbatim: String(author.prefix(1)).uppercased()).font(.caption.bold())
                            .frame(width: 24, height: 24).background(Color("bg5"), in: .circle).accessibilityHidden(true)
                        Text(verbatim: author)
                    }
                }
            }
            if let url = pull.url {
                Button { Task { await UIApplication.shared.open(url) } } label: {
                    LabeledContent("Pull request") {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(verbatim: "#\(number)")
                            Image(systemName: "arrow.up.right").font(.footnote).accessibilityHidden(true)
                        }
                        .fixedSize(horizontal: true, vertical: false)
                    }
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityHint("Open on GitHub")
                .accessibilityIdentifier("pull-request-github")
            } else { LabeledContent("Pull request") { Text(verbatim: "#\(number)") } }
        }
        Section {
            NavigationLink(value: Route.activity(pull.repository)) {
                LabeledContent("Activity") {
                    if let page = model.work.reviews.page(pull), let count = page.count {
                        Text(verbatim: String(count) + (page.inline?.result.threadsTruncated == true ? "+" : ""))
                    }
                }
            }
            .accessibilityIdentifier("status-activity")
            NavigationLink("Description", value: Route.description(pull.repository)).accessibilityIdentifier("status-description")
            NavigationLink(value: Route.checks(pull.repository)) {
                LabeledContent("Checks") {
                    if let checks = pull.checks, checks.partial == nil, let total = checks.total, total == checks.checks.count {
                        let good = checks.checks.count { $0.outcome == .passed || $0.outcome == .skipped }
                        Text(verbatim: "\(good)/\(total + (checks.expected?.count ?? 0))")
                            .foregroundStyle(checks.checks.contains { $0.outcome == .failed } ? ZerosColor.deletionText : ZerosColor.secondary)
                    }
                }
            }
            .accessibilityIdentifier("status-checks")
        }
    }

    @ViewBuilder private func files(_ pull: PullRequestWork, compact: Bool) -> some View {
        let totals = model.statusTotals(for: pull)
        let lines = totals.lines
        NavigationLink(value: Route.files(pull.repository)) {
            LabeledContent("Files changed") {
                if let count = totals.files { Text(verbatim: String(count)) }
            }
        }
        .accessibilityLabel("Files changed")
        .accessibilityValue(Text(verbatim: totals.files.map(String.init) ?? ""))
        .accessibilityHint("Shows workspace changes")
        .accessibilityIdentifier("status-files")
        if !compact, lines != .none {
            LabeledContent("Lines changed") { SessionLineCounts(added: lines.added, removed: lines.removed, rowStyle: true) }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Lines changed")
                .accessibilityValue(Text(verbatim: lines.spoken))
                .accessibilityIdentifier("status-lines")
        }
    }

    @ViewBuilder private func actions(_ pull: PullRequestWork, inline: Bool) -> some View {
        let step = next(pull)
        let ready = pull.stage == .draft && pull.pull?.canMerge == true && model.allows(.merge)
        if !model.isViewOnly && !pull.missed && (step != nil || ready) {
            VStack(spacing: 10) {
                if ready {
                    action(String(localized: "Ready for review"), bright: !inline) {
                        let revision = pull.reviewRevision
                        Task {
                            let sent = await pull.markReady {
                                model.allows(.merge) && model.workspace == pull.workspace && pull.reviewRevision == revision &&
                                    model.work.pulls.contains { $0 === pull }
                            }
                            if !sent { model.work.problem = pull.refusal }
                        }
                    }
                } else if let step {
                    action(step.title, bright: !inline) {
                        model.take(step, of: pull)
                        if step != .archive && step != .merge { dismiss() }
                    }
                    if step == .create, pull.newWork, model.allows(.archive) {
                        action(SessionPullRequestFace.Step.archive.title, bright: false, id: "status-archive") {
                            model.take(.archive, of: pull)
                        }
                    }
                }
            }
            .disabled(pull.giving || pull.merging || pull.loading)
        }
    }

    private func action(_ title: String, bright: Bool, id: String = "session-pull-request-step", perform: @escaping () -> Void) -> some View {
        let button = Button(action: perform) {
            Text(verbatim: title).font(.body.weight(.semibold))
                .foregroundStyle(bright ? ZerosColor.canvas : ZerosColor.ink)
                .multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, minHeight: 34)
        }
        .buttonBorderShape(.capsule)
        .tint(bright ? ZerosColor.ink : ZerosColor.quietButton)
        .accessibilityIdentifier(id)
        return Group {
            if bright { button.buttonStyle(.borderedProminent) }
            else { button.buttonStyle(.bordered) }
        }
    }

    private func next(_ pull: PullRequestWork) -> SessionPullRequestFace.Step? {
        guard let stage = pull.stage else { return pull.none && model.hasChanges(pull) && model.allows(.create) ? .create : nil }
        let step = SessionPullRequestFace.of(stage, number: pull.number, base: "", newWork: pull.newWork && model.allows(.create)).step
        return step.flatMap { model.allows($0) ? $0 : nil }
    }

    private func read(again: Bool = false) async {
        guard model.scope.chats.online else { return }
        await withTaskGroup(of: Void.self) { group in
            if model.canWrite, !model.isWorking, model.row?.state == .known(.running) {
                group.addTask { [model] in
                    if again { await model.work.changes.load(again: true) }
                    else { await model.work.changes.refresh() }
                }
            }
            for pull in model.work.pulls {
                let before = pull.reviewRevision
                group.addTask { [model] in
                    await pull.read(again: again, details: true)
                    await model.work.reviews.read(pull, transport: model.store.transport, ifChanged: before != pull.reviewRevision)
                }
            }
        }
    }
}

private struct PullDescription: View {
    let model: SessionModel
    let pull: PullRequestWork
    let openChange: (String) -> Void
    @State private var blocks: [SessionBlock] = []

    var body: some View {
        Group {
            if blocks.isEmpty { QuietScreen(line: "No description") }
            else {
                ScrollView {
                    SessionBlocks(blocks: blocks, model: model)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 22).padding(.vertical, 14)
                        .tint(Color("accent-text"))
                        .environment(\.openURL, OpenURLAction { url in
                            if let file = SessionFileReference(url: url), model.canWrite, model.scope.chats.online,
                               !model.isAsleep, let work = model.work.changes.files(for: pull),
                               let change = work.files.first(where: { $0.repositoryPath == file.path }) {
                                openChange(change.path)
                                return .handled
                            }
                            return ["http", "https"].contains(url.scheme?.lowercased() ?? "") && url.host != nil ? .systemAction : .discarded
                        })
                }
            }
        }
        .task(id: pull.pull?.body) {
            let result = await Self.parse(pull.pull?.body ?? "")
            if !Task.isCancelled { blocks = result }
        }
    }

    @concurrent private nonisolated static func parse(_ body: String) async -> [SessionBlock] { ReviewRow.blocks(body) }
}

struct SessionSheetLoader: View {
    var body: some View {
        SessionQueueLoader(side: 20)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .accessibilityElement()
            .accessibilityLabel("Loading")
    }
}

/// "+6 −2" in green and red; a side with nothing is left out.
struct SessionLineCounts: View {
    let added: Int?
    let removed: Int?
    var rowStyle = false

    private var spoken: String {
        if let added, let removed { return String(localized: "\(added) lines added, \(removed) removed") }
        if let added { return String(localized: "\(added) lines added") }
        if let removed { return String(localized: "\(removed) lines removed") }
        return ""
    }

    var body: some View {
        let counts = HStack(spacing: 6) {
            if let added, added > 0 { Text(verbatim: "+\(added)").foregroundStyle(ZerosColor.additionText) }
            if let removed, removed > 0 { Text(verbatim: "−\(removed)").foregroundStyle(ZerosColor.deletionText) }
        }
        Group {
            if rowStyle { counts.font(.body) }
            else { counts.boardFont(13, design: .monospaced, relativeTo: .footnote) }
        }
        .fixedSize()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: spoken))
        .accessibilityHidden((added ?? 0) == 0 && (removed ?? 0) == 0)
    }
}

/// What stands over a group of rows: a folder, or a repository.
struct SessionListHeader: View {
    let title: String

    var body: some View {
        Text(verbatim: title).boardFont(14).foregroundStyle(ZerosColor.secondary).textCase(nil)
            .fixedSize(horizontal: false, vertical: true)
    }
}
