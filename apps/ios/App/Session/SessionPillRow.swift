import SwiftUI

nonisolated enum SessionPillFit: Int {
    case full, words, wake, number, first

    var shortWake: Bool { self == .wake || self == .number }
}

/// Measure whole rows. Shortening one button can leave enough room for all of its neighbor's words.
struct SessionPillChoices<Pill: View>: View {
    typealias Slot = SessionDockPlan.Slot
    let slots: [Slot]
    let arrow: Bool
    let canWake: Bool
    let numbered: Bool
    @ViewBuilder let pill: (Slot, SessionPillFit) -> Pill
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        ViewThatFits(in: .horizontal) {
            row(.full)
            if slots.contains(.pullRequest) { row(.words) }
            if canWake && slots.contains(.wake) { row(.wake) }
            if numbered && slots.contains(.pullRequest) { row(.number) }
            // At accessibility sizes keep both actions and let the words wrap.
            if slots.count == 2 && !size.isAccessibilitySize { row(.first) }
        }
    }

    private func row(_ fit: SessionPillFit) -> some View {
        SessionPillRow(arrow: arrow) {
            ForEach(slots.prefix(fit == .first ? 1 : 2), id: \.self) { slot in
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

    /// Only the last alternative may wrap. Leave a shorter label intact before sharing the rest.
    func widths(_ preferred: [CGFloat], in width: CGFloat) -> [CGFloat] {
        let room = max(0, width - (arrow ? Self.space : 0) - (preferred.count > 1 ? Self.gap : 0))
        let share = room / 2
        return preferred.enumerated().map { index, natural in
            let other = preferred.count == 2 ? min(share, preferred[1 - index]) : 0
            return min(natural, room - other)
        }
    }

    private func proposals(_ subviews: Subviews, in width: CGFloat) -> [ProposedViewSize] {
        let ideal = subviews.map { $0.sizeThatFits(.unspecified).width }
        let offers = widths(ideal, in: width)
        return zip(ideal, offers).map { natural, available in
            natural <= available ? .unspecified : ProposedViewSize(width: available, height: nil)
        }
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width.flatMap { $0.isFinite ? $0 : nil }
        let sizes = zip(subviews, proposals(subviews, in: width ?? .infinity)).map { $0.sizeThatFits($1) }
        let natural = naturalWidth(sizes.map(\.width))
        return CGSize(width: width ?? natural, height: sizes.map(\.height).max() ?? 0)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let offers = proposals(subviews, in: bounds.width)
        let widths = zip(subviews, offers).map { $0.sizeThatFits($1).width }
        let pills = widths.reduce(0, +) + (widths.count > 1 ? Self.gap : 0)
        var x = bounds.minX + Self.leading(width: bounds.width, pills: pills, arrow: arrow)
        for index in subviews.indices {
            subviews[index].place(at: CGPoint(x: x, y: bounds.midY), anchor: .leading, proposal: offers[index])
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
            .lineLimit(nil)
            .fixedSize(horizontal: false, vertical: true)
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
