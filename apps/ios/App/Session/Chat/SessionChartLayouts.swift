import SwiftUI

/// The words under a chart, each centred at its place and none over the edge. When they don't all fit beside each other,
/// only the first and the last one show, at the two ends.
nonisolated struct SessionChartPlaces: Layout {
    /// From 0 to 1.
    let places: [CGFloat]
    /// How far inside the ends the places begin.
    let edge: CGFloat
    private static let apart: CGFloat = 8

    /// Where each one begins, and how wide it may be. Nil for one that doesn't show.
    static func frames(_ widths: [CGFloat], at places: [CGFloat], in width: CGFloat, edge: CGFloat) -> [(start: CGFloat, width: CGFloat)?] {
        guard widths.count == places.count, widths.count > 1 else {
            return zip(widths, places).map { own, place in
                let own = min(own, width)
                return (max(0, min(width - own, place * width - own / 2)), own)
            }
        }
        let starts = zip(widths, places).map { own, place in
            max(0, min(width - own, edge + place * (width - 2 * edge) - own / 2))
        }
        if starts.indices.dropFirst().allSatisfy({ starts[$0] >= starts[$0 - 1] + widths[$0 - 1] + apart }) {
            return zip(starts, widths).map { ($0, $1) }
        }
        // Each takes what the other one leaves, and half if both are long.
        let last = widths.count - 1, room = max(0, width - apart)
        let first = min(widths[0], max(room / 2, room - widths[last])), end = min(widths[last], room - first)
        return widths.indices.map { $0 == 0 ? (0, first) : $0 == last ? (width - end, end) : nil }
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let sizes = subviews.map { $0.sizeThatFits(.unspecified) }
        return CGSize(width: proposal.width ?? sizes.map(\.width).reduce(0, +), height: sizes.map(\.height).max() ?? 0)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let frames = Self.frames(subviews.map { $0.sizeThatFits(.unspecified).width }, at: places, in: bounds.width, edge: edge)
        for (view, frame) in zip(subviews, frames) {
            // One without a place stays out of sight.
            view.place(at: CGPoint(x: bounds.minX + (frame?.start ?? -10_000), y: bounds.minY),
                       proposal: ProposedViewSize(width: frame?.width ?? 0, height: bounds.height))
        }
    }
}

/// Things beside each other that go on in the next line, as words do.
nonisolated struct SessionFlow: Layout {
    let across: CGFloat
    let down: CGFloat

    /// Where each one stands, and how high all of them are.
    static func places(_ sizes: [CGSize], in width: CGFloat, across: CGFloat, down: CGFloat) -> (places: [CGPoint], height: CGFloat) {
        var places: [CGPoint] = [], x: CGFloat = 0, y: CGFloat = 0, line: CGFloat = 0
        for size in sizes {
            if x > 0, x + size.width > width {
                (x, y) = (0, y + line + down)
                line = 0
            }
            places.append(CGPoint(x: x, y: y))
            x += size.width + across
            line = max(line, size.height)
        }
        return (places, y + line)
    }

    private func sizes(_ subviews: Subviews, _ width: CGFloat) -> [CGSize] {
        subviews.map { view in
            let own = view.sizeThatFits(.unspecified)
            return own.width > width ? view.sizeThatFits(ProposedViewSize(width: width, height: nil)) : own
        }
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity, sizes = sizes(subviews, width)
        let all = Self.places(sizes, in: width, across: across, down: down)
        let widest = zip(all.places, sizes).map { $0.x + $1.width }.max() ?? 0
        return CGSize(width: width.isFinite ? width : widest, height: all.height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let sizes = sizes(subviews, bounds.width)
        for ((view, size), place) in zip(zip(subviews, sizes), Self.places(sizes, in: bounds.width, across: across, down: down).places) {
            view.place(at: CGPoint(x: bounds.minX + place.x, y: bounds.minY + place.y), proposal: ProposedViewSize(size))
        }
    }
}
