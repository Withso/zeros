import SwiftUI

/// The whole plan on a page of its own, with the card's buttons under it. Closed without an answer, the plan waits.
struct SessionPlanSheet: View {
    let plan: SessionPlan
    var newChat: (() -> Void)?
    /// Nil for a plan that is decided already.
    var answer: ((SessionPlanAnswer) -> Void)?
    @State private var blocks: [MarkdownBlock] = []
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if let about {
                        TranscriptMarkdown(blocks: [blocks[0]])
                        Text(TranscriptMarkdown.styled(about)).font(.body).lineSpacing(2).foregroundStyle(ZerosColor.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    TranscriptMarkdown(blocks: Array(blocks.dropFirst(about == nil ? 0 : 2)), copy: copy)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 20).padding(.vertical, 12)
            }
            .safeAreaInset(edge: .bottom) { buttons }
            .navigationTitle("Plan")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { Button(role: .close) { dismiss() } }
                ToolbarItem(placement: .topBarTrailing) { ShareLink(item: plan.markdown) }
            }
        }
        .tint(ZerosColor.ink)
        .presentationDragIndicator(.visible)
        .onAppear { blocks = MarkdownBlock.parse(plan.markdown) }
        .accessibilityIdentifier("plan-sheet")
    }

    @ViewBuilder private var buttons: some View {
        if let answer {
            SessionPlanButtons(plan: plan, newChat: newChat.map { start in { dismiss(); start() } }) { choice in
                dismiss()
                answer(choice)
            }
            .padding(.horizontal, 16).padding(.vertical, 12)
            .background(Color(uiColor: .systemBackground))
        }
    }

    /// The words right under the plan's title: what it is about, quieter than what it does.
    private var about: AttributedString? {
        guard blocks.count > 1, case .heading = blocks[0], case .prose(let text) = blocks[1],
              TranscriptMarkdown.listItem(text) == nil else { return nil }
        return text
    }

    private func copy(_ code: String) {
        SessionClipboard.copy(code)
    }
}
