import SwiftUI
import ZerosCore

/// One list below the checks. A refresh can finish under a lifted row or an open conversation.
struct SessionReviewComments: View {
    let model: SessionModel
    let pull: PullRequestWork
    @State private var held: ReviewWork.Page?
    @Environment(\.openURL) private var openURL

    var body: some View {
        if let current = model.work.reviews.page(pull), held != nil || !current.rows.isEmpty {
            let page = held ?? current
            Section {
                ForEach(page.rows) { row in
                    NavigationLink {
                        SessionReviewThread(model: model, row: row, pull: pull)
                            .navigationTitle(Text(verbatim: row.title))
                            .onAppear { held = page }
                            .onDisappear { held = nil }
                    } label: {
                        SessionReviewExcerpt(row: row)
                    }
                    .navigationLinkIndicatorVisibility(.hidden)
                    .listRowInsets(EdgeInsets(top: 12, leading: 16, bottom: 12, trailing: 16))
                    .accessibilityIdentifier("review-" + row.id)
                    .accessibilityActions { actions(row) }
                    .contextMenu {
                        actions(row)
                            .onAppear { held = page }
                            .onDisappear { held = nil }
                    }
                }
            } header: {
                HStack {
                    SessionListHeader(title: String(localized: "Comments"))
                    Spacer()
                    let more = page.inline?.result.threadsTruncated == true
                    SessionListHeader(title: "\(page.rows.count)" + (more ? "+" : ""))
                }
            }
        }
    }

    @ViewBuilder private func actions(_ row: ReviewRow) -> some View {
        if model.canWrite, model.work.reviews.canAdd(row, to: pull) {
            Button {
                model.addReview(row, from: pull)
            } label: { Label("Add to chat", image: "lucide-message-square") }
        }
        Button { SessionClipboard.copy(ReviewRow.visibleBody(row.comment.first.body)) } label: { Label("Copy", image: "lucide-copy") }
        if let url = row.reference.url.flatMap(PullRequestWork.web) ?? pull.url {
            Divider()
            Button { openURL(url) } label: { Label("Open on GitHub", image: "lucide-arrow-up-right") }
        }
    }
}

private struct SessionReviewExcerpt: View {
    let row: ReviewRow

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            SessionReviewName(name: row.author, place: row.comment.file == nil ? nil : row.place)
            SessionText(row.preview, style: .init(size: 16, line: 23, scalesLike: .callout), color: ZerosColor.secondary)
                .lineLimit(4)
            if let replies = row.replies { SessionListHeader(title: replies) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(.rect)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: [row.author, row.comment.file == nil ? nil : row.place, String(row.preview.characters), row.replies]
            .compactMap(\.self).joined(separator: ", ")))
    }
}

private struct SessionReviewName: View {
    let name: String
    var place: String?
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
            if let place {
                Text(verbatim: place).boardFont(14).foregroundStyle(ZerosColor.secondary)
                    .lineLimit(size.isAccessibilitySize ? 2 : 1).truncationMode(.middle)
                    .frame(maxWidth: .infinity, alignment: size.isAccessibilitySize ? .leading : .trailing)
            }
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
            if model.canWrite, pull.map({ model.work.reviews.canAdd(row, to: $0) }) ?? true {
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
        guard canWrite, pull.map({ work.reviews.canAdd(row, to: $0) }) ?? true else { return }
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
