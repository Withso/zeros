import SwiftUI
import UIKit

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
                TranscriptMarkdown(blocks: blocks, copy: copy)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 20).padding(.vertical, 12)
            }
            .background(ZerosColor.canvas)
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
            .background(ZerosColor.canvas)
        }
    }

    private func copy(_ code: String) {
        UIPasteboard.general.setItems([["public.utf8-plain-text": code]], options: [.localOnly: true])
    }
}
