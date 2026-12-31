import SwiftUI

nonisolated struct SessionPillRow: Layout {
    let arrow: Bool
    private static let space: CGFloat = 44 + 8

    static func leading(width: CGFloat, pills: CGFloat, arrow: Bool) -> CGFloat {
        let free = width - pills
        return max(0, min(free / 2, free - (arrow ? space : 0)))
    }

    private func proposal(_ width: CGFloat) -> ProposedViewSize {
        ProposedViewSize(width: max(0, width - (arrow ? Self.space : 0)), height: nil)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let row = subviews.first else { return .zero }
        let width = proposal.width.flatMap { $0.isFinite ? $0 : nil } ?? row.sizeThatFits(.unspecified).width + (arrow ? Self.space : 0)
        return CGSize(width: width, height: row.sizeThatFits(self.proposal(width)).height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard let row = subviews.first else { return }
        let size = self.proposal(bounds.width)
        let x = Self.leading(width: bounds.width, pills: row.sizeThatFits(size).width, arrow: arrow)
        row.place(at: CGPoint(x: bounds.minX + x, y: bounds.midY), anchor: .leading, proposal: size)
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
