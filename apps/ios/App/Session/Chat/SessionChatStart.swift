import SwiftUI
import ZerosCore

/// The top of a chat: when it began, and with which agent and model.
struct SessionChatStart: View {
    let model: SessionModel
    let page: SessionPage
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let began = began
        VStack(spacing: 2) {
            if let time = began.time { Text(verbatim: SessionWhen().dated(time)) }
            if typeSize.isAccessibilitySize {
                names(began, dot: false)
            } else {
                // Names too long for one line stand below each other, as at the large sizes.
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 6) { names(began, dot: true) }
                    VStack(spacing: 2) { names(began, dot: false) }
                }
            }
        }
        .boardFont(14)
        .foregroundStyle(ZerosColor.quiet)
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
        .padding(.top, 14).padding(.bottom, 6)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("chat-start")
    }

    @ViewBuilder private func names(_ began: Began, dot: Bool) -> some View {
        if let agent = began.agent { Text(verbatim: agent) }
        if dot, began.agent != nil, began.model != nil {
            // A drawn dot: the glyph's few pixels fail the contrast check at any colour.
            Circle().fill(ZerosColor.quiet).frame(width: 3, height: 3).accessibilityHidden(true)
        }
        if let name = began.model { Text(verbatim: name) }
    }

    private struct Began {
        var time: Date?
        var agent: String?
        var model: String?
    }

    private var began: Began {
        let store = model.store, summary = store.metadata?.fields ?? [:], options = model.agentOptions
        let first = page.items.lazy.compactMap { if case .message(let message) = $0 { message } else { nil } }.first
        // The chat's own words about its agent are of today. The first turn knows what it began with.
        let turn = first.flatMap { page.turns[$0.id] }, agent = turn?.agent ?? store.savedAgent
        let time = summary["createdAt"]?.integer ?? first?.sentAt
        return Began(time: time.map { Date(timeIntervalSince1970: Double($0) / 1000) },
                     agent: SessionNames.agent(agent, saved: summary["agentName"]?.text, in: options),
                     model: SessionNames.model(turn?.model ?? store.lastRun?.model, of: agent, in: options))
    }
}

/// The chat's start over its rows. Whether the chat is longer than its room, and so says when it began, is worked out with
/// the rows: a line that came a moment later would push them down.
nonisolated struct SessionStartLayout: Layout {
    let gap: CGFloat
    /// Whether the chat is a long one, once that is known.
    let isLong: Bool?

    /// What the start and the space under it take above the rows.
    static func above(start: CGFloat, rows: CGFloat, room: CGFloat, gap: CGFloat, isLong: Bool?) -> CGFloat {
        start > 0 && isLong ?? (rows > room) ? start + gap : 0
    }

    /// The parts: the start, one as high as the chat's room, and the rows.
    private func above(_ parts: Subviews, _ rows: CGFloat, _ width: CGFloat?) -> CGFloat {
        guard parts.count == 3 else { return 0 }
        return Self.above(start: parts[0].sizeThatFits(ProposedViewSize(width: width, height: nil)).height, rows: rows,
                          room: parts[1].sizeThatFits(.unspecified).height, gap: gap, isLong: isLong)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let rows = subviews.last?.sizeThatFits(ProposedViewSize(width: proposal.width, height: nil)) else { return .zero }
        return CGSize(width: proposal.width ?? rows.width, height: rows.height + above(subviews, rows.height, proposal.width))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard let rows = subviews.last else { return }
        let free = ProposedViewSize(width: bounds.width, height: nil)
        let above = above(subviews, rows.sizeThatFits(free).height, bounds.width)
        for part in subviews.dropLast() {
            // A start that isn't shown stays out of sight until the chat knows that it needs none.
            part.place(at: CGPoint(x: bounds.minX, y: above > 0 ? bounds.minY : bounds.minY - 10_000), proposal: free)
        }
        rows.place(at: CGPoint(x: bounds.minX, y: bounds.minY + above), proposal: free)
    }
}
