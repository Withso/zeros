import SwiftUI

nonisolated struct SessionPillRow: Layout {
    let arrow: Bool
    private static let gap: CGFloat = 8
    private static let space: CGFloat = 44 + gap

    static func leading(width: CGFloat, pills: CGFloat, arrow: Bool) -> CGFloat {
        let free = width - pills
        return max(0, min(free / 2, free - (arrow ? space : 0)))
    }

    /// Up to two pills. Leave a shorter label intact before sharing the rest.
    func widths(_ ideal: [CGFloat], in width: CGFloat) -> [CGFloat] {
        let room = max(0, width - (arrow ? Self.space : 0) - (ideal.count > 1 ? Self.gap : 0))
        let share = room / 2
        return ideal.enumerated().map { index, natural in
            let other = ideal.count == 2 ? min(share, ideal[1 - index]) : 0
            return min(natural, room - other)
        }
    }

    private func proposals(_ subviews: Subviews, in width: CGFloat) -> [ProposedViewSize] {
        let ideal = subviews.map { $0.sizeThatFits(.unspecified).width }
        // A second, narrower proposal inside an HStack can switch ViewThatFits to
        // an abbreviation after the stack has already reserved the full label.
        return zip(ideal, widths(ideal, in: width)).map { natural, available in
            natural <= available ? .unspecified : ProposedViewSize(width: available, height: nil)
        }
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width.flatMap { $0.isFinite ? $0 : nil }
        let sizes = zip(subviews, proposals(subviews, in: width ?? .infinity)).map { $0.sizeThatFits($1) }
        let natural = sizes.reduce(0) { $0 + $1.width } + (sizes.count > 1 ? Self.gap : 0) + (arrow ? Self.space : 0)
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
            .boardFont(15, weight: .medium)
            .foregroundStyle(ZerosColor.ink)
            .lineLimit(size.isAccessibilitySize ? 2 : 1)
            .minimumScaleFactor(0.75)
            .padding(.horizontal, size.isAccessibilitySize ? 10 : 15)
            .padding(.vertical, size.isAccessibilitySize ? 6 : 0)
            .frame(minWidth: 44, minHeight: 40)
            .background {
                if opaque { Capsule().fill(ZerosColor.surface) }
                else { Color.clear.glassEffect(.board, in: .capsule) }
            }
            .frame(minHeight: 44)
            .contentShape(.rect)
            .opacity(configuration.isPressed ? 0.7 : 1)
    }
}
