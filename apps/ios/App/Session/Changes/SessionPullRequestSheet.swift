import SwiftUI
import ZerosCore

/// The pull request: where it stands, its checks, and the way to GitHub, where the rest is. A workspace with several
/// repositories has a part for each.
struct SessionPullRequestSheet: View {
    let model: SessionModel
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let pulls = model.work.pulls
        SessionSheet(title: pulls.count > 1 ? String(localized: "Pull requests") : String(localized: "Pull request")) {
            content(pulls)
                .navigationSubtitle(pulls.count == 1 ? pulls[0].number.map { Text(verbatim: "#\($0)") } ?? Text(verbatim: "") : Text(verbatim: ""))
        }
        .task { await read(pulls) }
        .onChange(of: pulls.map { $0.loading ? nil : $0.reviewRevision }) {
            for pull in pulls where !pull.loading {
                Task { await model.work.reviews.read(pull, transport: model.store.transport, ifChanged: true) }
            }
        }
        .sessionQuestions(model, inSheet: true)
    }

    @ViewBuilder private func content(_ pulls: [PullRequestWork]) -> some View {
        if pulls.count == 1, pulls[0].stage == nil {
            SessionNoPullRequest(model: model, pull: pulls[0], create: create, retry: { await read(pulls) })
        } else {
            List {
                ForEach(pulls, id: \.repository) { pull in
                    SessionPullRequestParts(model: model, pull: pull, several: pulls.count > 1, create: create)
                }
            }
            .listStyle(.insetGrouped)
            .listSectionSpacing(14)
            .contentMargins(.top, 0, for: .scrollContent)
            .environment(\.defaultMinListRowHeight, 46)
            .refreshable { await read(pulls, again: true) }
        }
    }

    private func read(_ pulls: [PullRequestWork], again: Bool = false) async {
        await withTaskGroup(of: Void.self) { group in
            for pull in pulls {
                let before = pull.reviewRevision
                group.addTask { [model] in
                    await pull.read(again: again)
                    await model.work.reviews.read(pull, transport: model.store.transport, ifChanged: before != pull.reviewRevision)
                }
            }
        }
    }

    /// The task goes to the chat, which stands behind the sheet.
    private func create(_ pull: PullRequestWork) {
        model.take(.create, of: pull)
        dismiss()
    }
}

/// In place of the one pull request: that there is none, or that GitHub couldn't be asked.
private struct SessionNoPullRequest: View {
    let model: SessionModel
    let pull: PullRequestWork
    let create: (PullRequestWork) -> Void
    let retry: () async -> Void

    var body: some View {
        if pull.missed {
            QuietScreen(line: "Couldn’t ask GitHub", button: "Try again", busy: pull.loading) { Task { await retry() } }
        } else if !pull.none {
            SessionSheetLoader()
        } else if model.allows(.create), model.hasChanges(pull) {
            QuietScreen(line: "No pull request yet", button: "Create PR", busy: pull.giving) { create(pull) }
        } else {
            QuietScreen(line: "No pull request yet")
        }
    }
}

/// The loader in the middle of a sheet that waits for its first answer.
struct SessionSheetLoader: View {
    var body: some View {
        SessionQueueLoader(side: 20)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .accessibilityElement()
            .accessibilityLabel("Loading")
    }
}

private struct SessionPullRequestParts: View {
    let model: SessionModel
    let pull: PullRequestWork
    let several: Bool
    let create: (PullRequestWork) -> Void
    @Environment(\.openURL) private var openURL

    var body: some View {
        if let stage = pull.stage {
            Section {
                ForEach(SessionCheckLine.all(pull.checks, now: Date())) { SessionCheckRow(line: $0) }
            } header: {
                // Not a row: a list cuts what stands near the round corners of its first and last one.
                VStack(alignment: .leading, spacing: 8) {
                    name
                    SessionPullRequestHead(pull: pull, stage: stage, base: model.row.map { model.base(of: pull, $0) } ?? "main")
                }
                .textCase(nil)
                .listRowInsets(EdgeInsets(top: 6, leading: 6, bottom: 12, trailing: 6))
            }
            SessionReviewComments(model: model, pull: pull)
            if pull.newWork, model.allows(.create) {
                Section {
                    SessionCardButton(title: Text("Create PR")) { create(pull) }.disabled(pull.giving).bareRow()
                }
                if model.allows(.archive), model.work.pulls.first(where: \.newWork) === pull {
                    Section {
                        SessionCardButton(title: Text("Archive")) { model.take(.archive, of: pull) }.bareRow()
                    }
                }
            }
            if let url = pull.url {
                Section {
                    SessionCardButton(title: Text("Open on GitHub"), id: "pull-request-github") { openURL(url) }.bareRow()
                }
            }
        } else {
            Section { none } header: { name }
        }
    }

    @ViewBuilder private var name: some View {
        if several, let repository = pull.repository { SessionListHeader(title: repository) }
    }

    @ViewBuilder private var none: some View {
        Text(pull.missed ? "Couldn’t ask GitHub" : pull.none ? "No pull request yet" : "Asking GitHub…")
            .font(.callout).foregroundStyle(ZerosColor.secondary)
        if pull.none, model.allows(.create), model.hasChanges(pull) {
            SessionCardButton(title: Text("Create PR")) { create(pull) }.disabled(pull.giving).bareRow()
        }
    }
}

/// The title, and in one line whether it is open, what it waits for, and how much it changes.
private struct SessionPullRequestHead: View {
    let pull: PullRequestWork
    let stage: PullRequestStage
    let base: String
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let face = SessionPullRequestFace.of(stage, number: pull.number, base: base)
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: pull.pull?.title ?? pull.number.map { "#\($0)" } ?? "")
                .boardFont(18, weight: .semibold, relativeTo: .headline).foregroundStyle(ZerosColor.ink)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
            let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
                : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
            layout {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Image(face.icon).font(.subheadline).foregroundStyle(face.tone.color).accessibilityHidden(true)
                    Text(verbatim: SessionPullRequestFace.line(stage, base: base, checks: pull.checks, mergeableState: pull.pull?.mergeableState))
                        .font(.subheadline).foregroundStyle(ZerosColor.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                SessionLineCounts(added: pull.pull?.additions, removed: pull.pull?.deletions)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("pull-request-state")
    }
}

/// A check with what it came to and how long it took. A tap opens its page.
private struct SessionCheckRow: View {
    let line: SessionCheckLine
    @Environment(\.openURL) private var openURL

    var body: some View {
        Group {
            if let page = line.page {
                Button { openURL(page) } label: { words }.accessibilityHint("Opens its page")
            } else {
                words
            }
        }
        .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
        // The line starts at the mark, not at the words.
        .alignmentGuide(.listRowSeparatorLeading) { _ in 0 }
    }

    private var words: some View {
        HStack(spacing: 12) {
            SessionCheckMark(outcome: line.outcome).frame(minWidth: 20)
            Text(verbatim: line.name).font(.callout).foregroundStyle(ZerosColor.ink)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            if let time = line.time {
                Text(verbatim: time).font(.subheadline).foregroundStyle(ZerosColor.secondary).monospacedDigit().fixedSize()
            }
        }
        .contentShape(.rect)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: line.spoken))
    }
}

private struct SessionCheckMark: View {
    let outcome: CloudPullRequestChecks.Check.Outcome

    var body: some View {
        switch outcome {
        case .passed: Image("lucide-check").font(.body).foregroundStyle(Color("green-text"))
        case .failed: Image("lucide-x").font(.body).foregroundStyle(Color("red-text"))
        case .running: SessionQueueLoader(side: 15)
        case .queued: Image("lucide-circle").boardFont(14).foregroundStyle(ZerosColor.quiet)
        case .waiting: Image("lucide-clock-4").font(.subheadline).foregroundStyle(Color("yellow-text"))
        }
    }
}

/// "+6 −2" in green and red; a side with nothing is left out.
struct SessionLineCounts: View {
    let added: Int?
    let removed: Int?

    var body: some View {
        HStack(spacing: 6) {
            if let added, added > 0 { Text(verbatim: "+\(added)").foregroundStyle(ZerosColor.additionText) }
            if let removed, removed > 0 { Text(verbatim: "−\(removed)").foregroundStyle(ZerosColor.deletionText) }
        }
        .boardFont(13, design: .monospaced, relativeTo: .footnote)
        .fixedSize()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text("\(added ?? 0) lines added, \(removed ?? 0) removed"))
        .accessibilityHidden((added ?? 0) + (removed ?? 0) == 0)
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

private extension View {
    /// A row of a grouped list without its card.
    func bareRow() -> some View {
        listRowInsets(EdgeInsets())
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
    }
}
