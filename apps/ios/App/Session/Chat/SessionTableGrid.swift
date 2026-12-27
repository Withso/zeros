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
        SessionTableLayout(columns: columns, widest: SessionTableCell.widest(hundred), least: least) {
            ForEach(0..<rows.count * columns, id: \.self) { index in
                cell(row: index / columns, column: index % columns)
            }
        }
    }

    private func cell(row: Int, column: Int) -> some View {
        let cell = SessionTableCell(words: rows[row][column], isHead: row == 0, column: column, columns: rows[row].count, pinned: pinned)
        return cell.zIndex(cell.layer)
    }
}

/// A table with too many cells to lay them all out at once: only the rows in sight are there. Their widths are worked out
/// before, from the longest words of each column.
struct SessionLongTable: View {
    let rows: [[AttributedString]]
    let least: CGFloat
    let pinned: SessionTableGrid.Pinned
    @State private var own: [CGFloat] = []
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let widths = SessionTableLayout.fitted(own, to: least > own.reduce(0, +) ? least : nil)
        LazyVStack(alignment: .leading, spacing: 0, pinnedViews: .sectionHeaders) {
            if let head = rows.first, widths.count == head.count {
                Section {
                    ForEach(1..<rows.count, id: \.self) { line($0, widths) }
                } header: {
                    // Apple keeps it at the top.
                    line(0, widths).background(ZerosColor.canvas)
                }
            }
        }
        .frame(width: max(least, widths.reduce(0, +)), alignment: .leading)
        .onChange(of: typeSize, initial: true) { own = Self.widths(rows) }
    }

    private func line(_ row: Int, _ widths: [CGFloat]) -> some View {
        HStack(alignment: .top, spacing: 0) {
            ForEach(widths.indices, id: \.self) { column in
                let cell = SessionTableCell(words: rows[row][column], isHead: row == 0, column: column, columns: widths.count,
                                            pinned: .init(head: false, column: pinned.column))
                cell.frame(width: widths[column]).zIndex(cell.layer)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    /// A few of the longest words are measured, for the longest one by its letters isn't always the widest.
    static func widths(_ rows: [[AttributedString]]) -> [CGFloat] {
        let scale = UIFontMetrics(forTextStyle: .subheadline), columns = rows.first?.count ?? 0
        let fonts = [UIFont.systemFont(ofSize: scale.scaledValue(for: 14), weight: .semibold), UIFont.systemFont(ofSize: scale.scaledValue(for: 15))]
        let widest = SessionTableCell.widest(scale.scaledValue(for: 100)), sides = SessionTableCell.sides(columns)
        return (0..<columns).map { column in
            let words = rows.map { String($0[column].characters) }
            let longest = words.indices.dropFirst().sorted { words[$0].utf16.count > words[$1].utf16.count }.prefix(8)
            let wide = ([0] + longest).map { row in
                (words[row] as NSString).size(withAttributes: [.font: fonts[row == 0 ? 0 : 1]]).width
            }.max() ?? 0
            return min(widest, (wide + sides.leading + sides.trailing).rounded(.up) + 1)
        }
    }
}

/// One cell, with what keeps it in its place while the table scrolls.
struct SessionTableCell: View {
    let words: AttributedString
    let isHead: Bool
    let column: Int
    let columns: Int
    let pinned: SessionTableGrid.Pinned

    /// More columns than two stand further apart, so that they read as columns while they scroll.
    static func sides(_ columns: Int) -> (leading: CGFloat, trailing: CGFloat) { (12, columns > 2 ? 34 : 12) }

    /// A long text in a wide table wraps too, or the table would be as long as the text. `hundred`: what 100 points have
    /// become with the text size.
    static func widest(_ hundred: CGFloat) -> CGFloat { min(240 * hundred / 100, 300) }

    private var staysTop: Bool { isHead && pinned.head }
    private var staysLeft: Bool { column == 0 && pinned.column }
    /// What stays is over what moves.
    var layer: Double { staysTop && staysLeft ? 3 : staysTop ? 2 : staysLeft ? 1 : 0 }

    var body: some View {
        if staysTop || staysLeft {
            cell
                // What stays covers what moves under it, also beside the notch when the iPhone is turned.
                .background { ZerosColor.canvas.padding(.leading, staysLeft ? -80 : 0) }
                .visualEffect { [staysTop, staysLeft] content, proxy in
                    let frame = proxy.frame(in: .named(SessionTableGrid.space))
                    return content.offset(x: staysLeft ? max(0, -frame.minX) : 0, y: staysTop ? max(0, -frame.minY) : 0)
                }
        } else {
            cell
        }
    }

    private var cell: some View {
        let sides = Self.sides(columns)
        return SessionText(words, style: isHead ? .columnTitle : .cell, color: isHead || column > 0 ? ZerosColor.secondary : ZerosColor.ink)
            .padding(.vertical, 9).padding(.top, isHead ? 0 : 0.5)
            .padding(.leading, sides.leading).padding(.trailing, sides.trailing)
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
