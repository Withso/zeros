import SwiftUI

/// A table in the chat. Two columns share the width and wrap; more keep their widths and scroll sideways when they are
/// too wide. Then a tap opens the table over the whole screen.
struct SessionTable: View {
    let rows: [[AttributedString]]
    let title: String?

    @State private var edges = SessionSidewaysEdges()
    @State private var isOpen = false
    @State private var width: CGFloat = 0

    private var columns: Int { rows.first?.count ?? 0 }
    private var isWide: Bool { columns > 2 && edges.overflows }

    var body: some View {
        Group {
            if columns <= 2 {
                SessionTableGrid(rows: rows)
            } else {
                SessionSidewaysScroll(edges: $edges, fades: false) { SessionTableGrid(rows: rows, least: width) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .background(Color("bg3"))
        .clipShape(.rect(cornerRadius: 14, style: .continuous))
        .overlay { RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(ZerosColor.ink.opacity(0.16), lineWidth: 0.5) }
        .contentShape(.rect)
        .onTapGesture { if isWide { isOpen = true } }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text("Table"))
        .accessibilityActions { if isWide { Button("Open table") { isOpen = true } } }
        .accessibilityIdentifier("session-table")
        .fullScreenCover(isPresented: $isOpen) { SessionTablePage(rows: rows, title: title) }
    }
}

/// The table over the whole screen. Its head and its first column stay while the rest moves.
private struct SessionTablePage: View {
    let rows: [[AttributedString]]
    let title: String?

    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var width: CGFloat = 0

    var body: some View {
        NavigationStack {
            // The line keeps the table out from under the bar, so its head can stay at the top.
            VStack(spacing: 0) {
                SessionHairline()
                ScrollView([.horizontal, .vertical]) {
                    // At the largest sizes a column that stays would leave no room for the others.
                    SessionTableGrid(rows: rows, least: width, pinned: .init(head: true, column: !typeSize.isAccessibilitySize))
                }
                .defaultScrollAnchor(.topLeading)
                .scrollBounceBehavior(.basedOnSize, axes: [.horizontal, .vertical])
                .coordinateSpace(.named(SessionTableGrid.space))
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
            }
            .background(ZerosColor.canvas)
            .navigationTitle(title ?? String(localized: "Table"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { Button(role: .close) { dismiss() } }
                ToolbarItem(placement: .topBarTrailing) {
                    ShareLink(item: SessionTableText.tabbed(rows)) { Label { Text("Share") } icon: { Image("lucide-share") } }
                }
            }
        }
        .tint(ZerosColor.ink)
    }
}

nonisolated enum SessionTableText {
    /// Rows as lines and columns with tabs between them, which Numbers, Excel and Notes paste as a table.
    static func tabbed(_ rows: [[AttributedString]]) -> String {
        rows.map { row in
            row.map { cell in
                String(cell.characters).split(whereSeparator: { $0.isNewline || $0 == "\t" }).joined(separator: " ")
            }.joined(separator: "\t")
        }.joined(separator: "\n")
    }
}
