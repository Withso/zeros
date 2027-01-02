import SwiftUI

/// A helper agent on a page of its own: what it was asked, and what it does, as the chat shows it. You can only read
/// here, since the main agent gets its answer.
struct SessionHelperPage: View {
    let id: String
    let model: SessionModel
    /// A helper this one started, on top of this page.
    @State private var next: SessionDestination?

    /// Read again each time, so the page goes on while the helper works and stays when it ends.
    private var helper: SessionHelper? { model.chat.page?.helpers[id] }

    var body: some View {
        let helper = helper
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 12) {
                if let helper {
                    if let task = helper.task { SessionHelperTask(text: task) }
                    items(helper)
                }
            }
            // Apple's bar ends 10 points under its buttons, so 4 more make the 14 of the frame.
            .padding(.horizontal, SessionMetrics.margin).padding(.top, 4).padding(.bottom, 30)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .sessionFollowsEnd(helper?.state == .running)
        .endsUnderTitle(ZerosColor.canvas)
        .background(ZerosColor.canvas)
        .navigationTitle(Text(verbatim: helper?.name ?? ""))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .principal) { title(helper) } }
        .environment(\.sessionHelperOpening, SessionHelperOpening { [weak model] other in
            guard let model else { return }
            next = SessionDestination(id: SessionModel.page(ofHelper: other)) { AnyView(SessionHelperPage(id: other, model: model)) }
        })
        .navigationDestination(item: $next) { $0.content() }
        // The chat under this page has disappeared, and its own listening with it.
        .sessionFollowsTasks(model)
        .task { await model.chat.follow(model) }
    }

    @ViewBuilder private func items(_ helper: SessionHelper) -> some View {
        if let page = model.chat.page {
            ForEach(helper.items) { item in
                SessionItemView(item: item, page: page, model: model)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        if let live = helper.live, helper.state == .running { SessionLiveLine(live: live, isMain: false, model: model) }
        // The same red words as in its card: without them the page would just stop.
        if helper.state == .failed, let line = helper.line {
            Text(verbatim: line).boardFont(16, relativeTo: .callout).foregroundStyle(ZerosColor.deletionText)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("helper-failure")
        }
    }

    private func title(_ helper: SessionHelper?) -> some View {
        VStack(spacing: 0) {
            HStack(spacing: 7) {
                if helper?.state == .running { SessionAgentMark(seed: id) }
                Text(verbatim: helper?.name ?? "").boardFont(16, weight: .semibold, relativeTo: .callout)
                    .foregroundStyle(ZerosColor.ink)
            }
            Text("Helper of \(SessionTitleMenu.title(model))").boardFont(12, relativeTo: .caption)
                .foregroundStyle(ZerosColor.quiet)
        }
        .lineLimit(1)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
        .accessibilityValue(Text(verbatim: helper.map { SessionHelperWords.state($0.state) } ?? ""))
        .accessibilityIdentifier("helper-title")
    }
}

/// What the helper was asked to do, in a quiet box. A long one shows its beginning.
private struct SessionHelperTask: View {
    let text: String
    @State private var open = false
    /// The heights of what shows and of all of it.
    @State private var shown: CGFloat = 0
    @State private var whole: CGFloat = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            words.lineLimit(open ? nil : 6)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { shown = $0 }
                .background(alignment: .top) {
                    words.fixedSize(horizontal: false, vertical: true)
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { whole = $0 }
                        .hidden()
                }
            if open || whole > shown + 1 { more }
        }
        .padding(.horizontal, 14).padding(.top, 12).padding(.bottom, open || whole > shown + 1 ? 0 : 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ZerosColor.surface, in: shape)
        .overlay { shape.strokeBorder(ZerosColor.ink.opacity(0.08), lineWidth: 0.5) }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("helper-task")
    }

    private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: 16, style: .continuous) }

    private var words: some View {
        Text(verbatim: text).boardFont(15).lineSpacing(3).foregroundStyle(ZerosColor.secondary)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var more: some View {
        Button { withAnimation(.snappy) { open.toggle() } } label: {
            Text(open ? "Show less" : "Show more").boardFont(15, weight: .medium).foregroundStyle(ZerosColor.ink)
                .frame(minHeight: 44).contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("helper-task-more")
    }
}

extension SessionModel {
    fileprivate static func page(ofHelper id: String) -> String { "helper-page-" + id }

    /// Opens a helper on its own page. What is open over the chat, such as the steps it was named in, goes.
    func open(helper id: String) {
        sheet = nil
        push(Self.page(ofHelper: id)) { [weak self] in
            if let self { SessionHelperPage(id: id, model: self) }
        }
    }
}
