import SwiftUI
import ZerosCore

struct SessionReviewComments: View {
    let model: SessionModel
    let pull: PullRequestWork
    @State private var held: ReviewWork.Page?
    @Environment(\.openURL) private var openURL
    @Environment(\.dynamicTypeSize) private var size

    private enum Item: Identifiable {
        case comment(ReviewRow)
        case commit(CloudPullCommit)

        var id: String {
            switch self {
            case .comment(let row): row.id
            case .commit(let commit): commit.sha
            }
        }

        var date: Double {
            switch self {
            case .comment(let row): row.comment.first.createdAt
            case .commit(let commit): commit.date
            }
        }
    }

    var body: some View {
        if let current = model.work.reviews.page(pull) {
            let page = held ?? current
            let items = page.rows.map(Item.comment) + (page.commits ?? []).map(Item.commit)
            if items.isEmpty {
                QuietScreen(line: page.count == nil ? "Couldn’t load activity" : "No activity yet")
            } else {
                ScrollView {
                    LazyVStack(spacing: 12) {
                        if canAdd, !page.rows.isEmpty {
                            Button {
                                for row in page.rows { model.addReview(row, from: pull) }
                            } label: {
                                Label("Add all to chat", image: "lucide-message-square-plus")
                                    .font(.subheadline.weight(.medium)).foregroundStyle(ZerosColor.ink).frame(minHeight: 30)
                            }
                            .buttonStyle(.bordered).buttonBorderShape(.capsule).tint(ZerosColor.quietButton)
                            .frame(maxWidth: .infinity, alignment: .trailing)
                        }
                        ForEach(items.sorted { $0.date < $1.date }) { item in
                            switch item {
                            case .comment(let row): comment(row, page)
                            case .commit(let commit): commitRow(commit)
                            }
                        }
                    }
                    .padding(.horizontal, 16).padding(.vertical, 6)
                }
                .refreshable { await reload() }
            }
        } else if !model.scope.chats.online {
            QuietScreen(line: "You’re offline")
        } else if model.work.reviews.failed(pull) {
            QuietScreen(line: "Couldn’t load activity", button: "Try again") { Task { await reload() } }
        } else { SessionSheetLoader() }
    }

    private var canAdd: Bool { model.canWrite && model.scope.chats.online && !pull.missed }

    private func reload() async {
        guard model.scope.chats.online else { return }
        await model.work.reviews.read(pull, transport: model.store.transport)
    }

    private func commitRow(_ commit: CloudPullCommit) -> some View {
        let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6))
            : AnyLayout(HStackLayout(spacing: 10))
        return layout {
            Image("lucide-git-commit-horizontal").accessibilityHidden(true)
            Text(verbatim: String(commit.message.prefix { !$0.isNewline })).font(.callout)
                .lineLimit(size.isAccessibilitySize ? nil : 1)
                .frame(maxWidth: .infinity, alignment: .leading)
            Text(verbatim: String(commit.sha.prefix(7))).font(.footnote.monospaced())
            ActivityDate(time: commit.date)
        }
        .foregroundStyle(ZerosColor.secondary).padding(.horizontal, 16).frame(minHeight: 44)
        .accessibilityElement(children: .combine)
    }

    private func comment(_ row: ReviewRow, _ page: ReviewWork.Page) -> some View {
        HStack(alignment: .top, spacing: 4) {
            NavigationLink {
                SessionReviewThread(model: model, row: row, pull: pull)
                    .endsUnderTitle(SessionPullRequestSheet.ground)
                    .navigationTitle(Text(verbatim: row.title))
                    .onAppear { held = page }
                    .onDisappear { held = nil }
            } label: {
                SessionReviewExcerpt(row: row).contentShape(.contextMenuPreview, .rect(cornerRadius: 26))
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("review-" + row.id)
            .accessibilityActions { actions(row) }
            .contextMenu {
                actions(row)
                    .onAppear { held = page }
                    .onDisappear { held = nil }
            }
            if canAdd, model.work.reviews.canAdd(row, to: pull) {
                Button { model.addReview(row, from: pull) } label: {
                    Image("lucide-message-square-plus").frame(width: 44, height: 44).contentShape(.rect)
                }
                .foregroundStyle(ZerosColor.secondary).padding(.top, 6)
                .accessibilityLabel("Add to chat").accessibilityIdentifier("add-" + row.id)
            }
        }
        .padding(.trailing, 8)
        .background(Color(uiColor: .secondarySystemGroupedBackground), in: .rect(cornerRadius: 26))
    }

    @ViewBuilder private func actions(_ row: ReviewRow) -> some View {
        if canAdd, model.work.reviews.canAdd(row, to: pull) {
            Button {
                model.addReview(row, from: pull)
            } label: { Label("Add to chat", image: "lucide-message-square-plus") }
        }
        Button { SessionClipboard.copy(ReviewRow.visibleBody(row.comment.first.body)) } label: { Label("Copy", image: "lucide-copy") }
        if let url = row.reference.url.flatMap(PullRequestWork.web) ?? pull.url {
            Divider()
            Button { openURL(url) } label: { Label("Open on GitHub", image: "lucide-arrow-up-right") }
        }
    }
}

struct ActivityDate: View {
    let time: Double
    var comment = false

    static func label(_ time: Double, now: Date, comment: Bool) -> String {
        let elapsed = now.timeIntervalSince1970 - time / 1000
        guard let seconds = Int(exactly: max(0, elapsed).rounded(.down)) else { return "" }
        let age = switch seconds {
        case 0..<60: String(localized: "\(seconds)s")
        case 60..<3600: String(localized: "\(seconds / 60)m")
        case 3600..<86400: String(localized: "\(seconds / 3600)h")
        default: String(localized: "\(seconds / 86400)d")
        }
        return comment ? String(localized: "\(age) ago") : age
    }

    var body: some View {
        Text(verbatim: Self.label(time, now: Date(), comment: comment))
            .font(.footnote).foregroundStyle(ZerosColor.secondary)
    }
}

private struct SessionReviewExcerpt: View {
    let row: ReviewRow

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            SessionReviewName(name: row.author, time: row.comment.first.createdAt)
            if row.comment.file != nil { SessionListHeader(title: row.place) }
            SessionText(row.preview, style: .init(size: 16, line: 23, scalesLike: .callout), color: ZerosColor.ink)
                .lineLimit(4)
            if let replies = row.replies { SessionListHeader(title: replies) }
        }
        // The card's own margin, or the lifted words of an open menu touch its edge.
        .padding(.vertical, 14).padding(.leading, 16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(.rect)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: [row.author, row.comment.file == nil ? nil : row.place, String(row.preview.characters), row.replies]
            .compactMap(\.self).joined(separator: ", ")))
    }
}

private struct SessionReviewName: View {
    let name: String
    var time: Double?
    @Environment(\.dynamicTypeSize) private var size
    @ScaledMetric(relativeTo: .callout) private var side: CGFloat = 22

    var body: some View {
        let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
            : AnyLayout(HStackLayout(spacing: 8))
        layout {
            HStack(spacing: 8) {
                Text(verbatim: String(name.prefix(1)).uppercased())
                    .boardFont(12, weight: .semibold).foregroundStyle(ZerosColor.secondary)
                    .frame(width: side, height: side).background(Color("bg5"), in: .circle)
                    .accessibilityHidden(true)
                Text(verbatim: name).boardFont(16, weight: .semibold, relativeTo: .callout)
                    .foregroundStyle(ZerosColor.ink).lineLimit(1).truncationMode(.middle)
            }
            if let time { ActivityDate(time: time, comment: true) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct SessionReviewThread: View {
    let model: SessionModel
    let row: ReviewRow
    var pull: PullRequestWork?

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 24) {
                SessionReviewMessage(model: model, message: row.comment.first)
                ForEach(row.comment.replies) { SessionReviewMessage(model: model, message: $0) }
            }
            .padding(.horizontal, SessionMetrics.margin).padding(.vertical, 16)
        }
        .navigationBarTitleDisplayMode(.inline)
        .navigationSubtitle(row.comment.line.map { Text("line \($0)") } ?? Text(verbatim: ""))
        .safeAreaInset(edge: .bottom) {
            if model.canWrite, model.scope.chats.online, pull.map({ model.work.reviews.canAdd(row, to: $0) }) ?? true {
                SessionCardButton(title: Text("Add to chat"), bright: true) { model.addReview(row, from: pull) }
                    .padding(.horizontal, SessionMetrics.margin).padding(.vertical, 12)
            }
        }
    }
}

private struct SessionReviewMessage: View {
    let model: SessionModel
    let message: ReviewComment.Message
    @State private var blocks: [SessionBlock] = []

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            SessionReviewName(name: message.author.login)
            SessionMarkdown(blocks: blocks, model: model)
        }
        .task(id: message.id) {
            let read = await Self.read(message.body)
            if !Task.isCancelled { blocks = read }
        }
    }

    @concurrent private nonisolated static func read(_ body: String) async -> [SessionBlock] { ReviewRow.blocks(body) }
}

extension SessionModel {
    fileprivate func addReview(_ row: ReviewRow, from pull: PullRequestWork?) {
        guard canWrite, scope.chats.online, pull.map({ work.reviews.canAdd(row, to: $0) }) ?? true else { return }
        composer.addReview(row.comment, reference: row.reference, label: row.label, detail: row.place)
    }

    func openReview(_ item: ComposerItem) {
        guard let reference = item.review else { return }
        Task {
            let staged = await composer.files.review(item.id, in: key)
            guard composer.items.contains(where: { $0.id == item.id }), sheet == nil else { return }
            if let staged, staged.reference == reference {
                let row = ReviewRow(comment: staged.comment, reference: reference)
                present("review-comment") {
                    SessionSheet(title: row.title, detents: [.large]) { SessionReviewThread(model: self, row: row) }
                }
            } else if composer.url(of: item) != nil {
                field.viewing = item.id
            } else if let url = reference.url.flatMap(PullRequestWork.web) {
                await UIApplication.shared.open(url)
            }
        }
    }
}
