import SwiftUI

nonisolated enum SessionPillFit: Int {
    case full, words, wake, number, first, compact, brief

    var shortWake: Bool { self == .wake || self == .number || self == .compact }
}

/// Measure whole rows. Shortening one button can leave enough room for all of its neighbor's words.
struct SessionPillChoices<Pill: View>: View {
    typealias Slot = SessionDockPlan.Slot
    let slots: [Slot]
    let arrow: Bool
    let canWake: Bool
    let numbered: Bool
    @ViewBuilder let pill: (Slot, SessionPillFit) -> Pill

    var body: some View {
        ViewThatFits(in: .horizontal) {
            row(.full)
            if slots.contains(.pullRequest) { row(.words) }
            if canWake && slots.contains(.wake) { row(.wake) }
            if numbered && slots.contains(.pullRequest) { row(.number) }
            if slots.count == 2 { row(.first) }
            // Only shorten the first label if it cannot fit even on its own.
            if slots.first == .limit { row(.brief) }
            row(.compact)
        }
    }

    private func row(_ fit: SessionPillFit) -> some View {
        SessionPillRow(arrow: arrow) {
            ForEach(slots.prefix(fit == .first || fit == .brief || fit == .compact ? 1 : 2), id: \.self) { slot in
                pill(slot, fit)
            }
        }
    }
}

nonisolated struct SessionPillRow: Layout {
    let arrow: Bool
    private static let gap: CGFloat = 8
    private static let space: CGFloat = 44 + gap

    static func leading(width: CGFloat, pills: CGFloat, arrow: Bool) -> CGFloat {
        let free = width - pills
        return max(0, min(free / 2, free - (arrow ? space : 0)))
    }

    func naturalWidth(_ widths: [CGFloat]) -> CGFloat {
        widths.reduce(0, +) + (widths.count > 1 ? Self.gap : 0) + (arrow ? Self.space : 0)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let sizes = subviews.map { $0.sizeThatFits(.unspecified) }
        let natural = naturalWidth(sizes.map(\.width))
        let width = proposal.width.flatMap { $0.isFinite ? $0 : nil }
        return CGSize(width: width ?? natural, height: sizes.map(\.height).max() ?? 0)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let widths = subviews.map { $0.sizeThatFits(.unspecified).width }
        let pills = widths.reduce(0, +) + (widths.count > 1 ? Self.gap : 0)
        var x = bounds.minX + Self.leading(width: bounds.width, pills: pills, arrow: arrow)
        for index in subviews.indices {
            subviews[index].place(at: CGPoint(x: x, y: bounds.midY), anchor: .leading, proposal: .unspecified)
            x += widths[index] + Self.gap
        }
    }
}

struct SessionPillStyle: ButtonStyle {
    @Environment(\.accessibilityReduceTransparency) private var opaque
    @Environment(\.dynamicTypeSize) private var size

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .boardFont(15)
            .foregroundStyle(ZerosColor.ink)
            .lineLimit(1)
            .fixedSize()
            .padding(.horizontal, size.isAccessibilitySize ? 10 : 15)
            .padding(.vertical, size.isAccessibilitySize ? 6 : 0)
            .frame(minWidth: 44, minHeight: 40)
            .background {
                if opaque { Capsule().fill(ZerosColor.surface) }
                else { Color.clear.glassEffect(.board, in: .capsule) }
            }
            .padding(.vertical, 2)
            .contentShape(.rect)
            .opacity(configuration.isPressed ? 0.7 : 1)
    }
}
