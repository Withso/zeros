import SwiftUI

/// The cells of a table with a head row over the rest.
struct SessionTableGrid: View {
    /// What stays in its place while the table scrolls.
    struct Pinned {
        var head = false
        var column = false
    }

    nonisolated static let space = "session-table"

    let rows: [[AttributedString]]
    /// The width to fill, where the table can't know it by itself.
    var least: CGFloat = 0
    var pinned = Pinned()

    @ScaledMetric(relativeTo: .subheadline) private var hundred: CGFloat = 100

    var body: some View {
        let columns = rows.first?.count ?? 0
        // A long text in a wide table wraps too, or the table would be as long as the text.
        SessionTableLayout(columns: columns, widest: min(240 * hundred / 100, 300), least: least) {
            ForEach(0..<rows.count * columns, id: \.self) { index in
                cell(row: index / columns, column: index % columns)
            }
        }
    }

    @ViewBuilder private func cell(row: Int, column: Int) -> some View {
        let staysTop = row == 0 && pinned.head, staysLeft = column == 0 && pinned.column
        if staysTop || staysLeft {
            words(row: row, column: column)
                // What stays covers what moves under it, also beside the notch when the iPhone is turned.
                .background { ZerosColor.canvas.padding(.leading, staysLeft ? -80 : 0) }
                .visualEffect { content, proxy in
                    let frame = proxy.frame(in: .named(Self.space))
                    return content.offset(x: staysLeft ? max(0, -frame.minX) : 0, y: staysTop ? max(0, -frame.minY) : 0)
                }
                .zIndex(staysTop && staysLeft ? 3 : staysTop ? 2 : 1)
        } else {
            words(row: row, column: column)
        }
    }

    private func words(row: Int, column: Int) -> some View {
        let isHead = row == 0
        let color = isHead || column > 0 ? ZerosColor.secondary : ZerosColor.ink
        return SessionText(rows[row][column], style: isHead ? .columnTitle : .cell, color: color)
            .padding(.vertical, 9).padding(.top, isHead ? 0 : 0.5)
            // More columns than two stand further apart, so that they read as columns while they scroll.
            .padding(.leading, 12).padding(.trailing, rows[row].count > 2 ? 34 : 12)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .overlay(alignment: .top) { if !isHead { ZerosColor.ink.opacity(0.08).frame(height: 0.5) } }
            .background(ZerosColor.ink.opacity(isHead ? 0.05 : 0))
            .accessibilityAddTraits(isHead ? .isHeader : [])
    }
}

/// Lays cells out in columns as wide as their widest cell.
nonisolated struct SessionTableLayout: Layout {
    let columns: Int
    /// No column is wider by itself.
    let widest: CGFloat
    let least: CGFloat

    /// The columns' own widths.
    func makeCache(subviews: Subviews) -> [CGFloat] {
        var widths = [CGFloat](repeating: 0, count: columns)
        for index in subviews.indices {
            widths[index % columns] = max(widths[index % columns], min(widest, subviews[index].sizeThatFits(.unspecified).width.rounded(.up)))
        }
        return widths
    }

    func updateCache(_ cache: inout [CGFloat], subviews: Subviews) { cache = makeCache(subviews: subviews) }

    /// The widths in a box. A narrow table fills it. Two columns share what there is, the first no less than it needs, as
    /// far as that leaves the second its part; more columns keep their widths and scroll.
    static func fitted(_ own: [CGFloat], to width: CGFloat?) -> [CGFloat] {
        guard let width, width.isFinite, width > 0, !own.isEmpty else { return own }
        let spare = width - own.reduce(0, +)
        if spare >= 0 { return own.map { $0 + spare / CGFloat(own.count) } }
        guard own.count <= 2 else { return own }
        guard own.count == 2 else { return [width] }
        let first = min(own[0], max(width * 0.4, width - own[1]))
        return [first, width - first]
    }

    private func widths(_ own: [CGFloat], _ proposal: ProposedViewSize) -> [CGFloat] {
        Self.fitted(own, to: proposal.width ?? (least > own.reduce(0, +) ? least : nil))
    }

    private func heights(_ widths: [CGFloat], _ subviews: Subviews) -> [CGFloat] {
        stride(from: 0, to: subviews.count, by: columns).map { start in
            (start..<min(start + columns, subviews.count)).map { index in
                subviews[index].sizeThatFits(ProposedViewSize(width: widths[index - start], height: nil)).height
            }.max() ?? 0
        }
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout [CGFloat]) -> CGSize {
        guard columns > 0 else { return .zero }
        let widths = widths(cache, proposal)
        return CGSize(width: widths.reduce(0, +), height: heights(widths, subviews).reduce(0, +))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout [CGFloat]) {
        guard columns > 0 else { return }
        let widths = widths(cache, proposal), heights = heights(widths, subviews)
        var y = bounds.minY
        for (row, height) in heights.enumerated() {
            var x = bounds.minX
            for (column, width) in widths.enumerated() where row * columns + column < subviews.count {
                subviews[row * columns + column].place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(width: width, height: height))
                x += width
            }
            y += height
        }
    }
}
