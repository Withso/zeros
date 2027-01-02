import SwiftUI

/// The whole plan on a page of its own, with the card's buttons under it. Closed without an answer, the plan waits.
struct SessionPlanSheet: View {
    let plan: SessionPlan
    var newChat: (() -> Void)?
    /// Nil when the plan is only for reading.
    var answer: ((SessionPlanAnswer) -> Void)?
    @State private var blocks: [SessionBlock] = []
    @Environment(SessionModel.self) private var model: SessionModel?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                words
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 20).padding(.vertical, 12)
            }
            .safeAreaInset(edge: .bottom) { buttons }
            .endsUnderTitle()
            .navigationTitle("Plan")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { Button(role: .close) { dismiss() } }
                ToolbarItem(placement: .topBarTrailing) { ShareLink(item: plan.markdown) }
            }
        }
        .tint(ZerosColor.ink)
        .presentationDragIndicator(.visible)
        .onAppear { blocks = SessionBlock.parse(plan.markdown) }
        .accessibilityIdentifier("plan-sheet")
    }

    @ViewBuilder private var buttons: some View {
        if let answer, canAnswer {
            SessionPlanButtons(plan: plan, newChat: newChat.map { start in { dismiss(); start() } }) { choice in
                dismiss()
                answer(choice)
            }
            .padding(.horizontal, 16).padding(.vertical, 12)
            .background(Color(uiColor: .systemBackground))
        }
    }

    private var canAnswer: Bool {
        guard let model else { return true }
        guard case .plan(let current) = model.desk.front else { return false }
        return current.plan == plan
    }

    /// The title, then quieter what the plan is about, then what it does. A plan often writes its headings as large as its
    /// title.
    @ViewBuilder private var words: some View {
        if let model {
            let about = Self.about(blocks), start = about == nil ? 0 : 2
            VStack(alignment: .leading, spacing: 12) {
                if let about {
                    SessionBlocks(blocks: [blocks[0]], model: model)
                    SessionText(about, color: ZerosColor.secondary)
                }
                SessionBlocks(blocks: blocks.dropFirst(start).enumerated().map { place, block in
                    if start + place > 0, case .heading(let level, let text) = block { .heading(max(level, 3), text) } else { block }
                }, model: model)
            }
            .tint(Color("accent-text"))
            // A file would open under this page.
            .environment(\.openURL, OpenURLAction { ["http", "https"].contains($0.scheme?.lowercased() ?? "") ? .systemAction : .discarded })
        } else {
            // The test page has no chat around its cards.
            SessionText(AttributedString(SessionPlainText(blocks).text))
        }
    }

    static func about(_ blocks: [SessionBlock]) -> AttributedString? {
        guard blocks.count > 1, case .heading = blocks[0], case .text(let text) = blocks[1] else { return nil }
        return text
    }
}
