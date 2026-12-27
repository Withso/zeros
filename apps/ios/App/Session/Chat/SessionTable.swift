import SwiftUI

/// A table in the chat. Two columns share the width and wrap; more keep their widths and scroll sideways when they are
/// too wide. Then a tap opens the table over the whole screen, and so it does when the table is too long for the chat.
struct SessionTable: View {
    let rows: [[AttributedString]]
    let title: String?

    @State private var edges = SessionSidewaysEdges()
    @State private var isOpen = false
    @State private var width: CGFloat = 0

    private var columns: Int { rows.first?.count ?? 0 }
    /// No more than 40 rows or 400 cells stand in the chat itself, under the head.
    private var most: Int { max(1, min(40, 400 / max(1, columns))) + 1 }
    private var isCut: Bool { rows.count > most }
    private var opens: Bool { isCut || (columns > 2 && edges.overflows) }

    var body: some View {
        let shown = isCut ? Array(rows.prefix(most)) : rows
        Group {
            if columns <= 2 {
                SessionTableGrid(rows: shown)
            } else {
                SessionSidewaysScroll(edges: $edges, fades: false) { SessionTableGrid(rows: shown, least: width) }
            }
        }
        .overlay(alignment: .bottom) {
            if isCut {
                LinearGradient(colors: [Color("bg3").opacity(0), Color("bg3")], startPoint: .top, endPoint: .bottom)
                    .frame(height: 72).allowsHitTesting(false)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .background(Color("bg3"))
        .clipShape(.rect(cornerRadius: 14, style: .continuous))
        .overlay { RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(ZerosColor.ink.opacity(0.16), lineWidth: 0.5) }
        .contentShape(.rect)
        .onTapGesture { if opens { isOpen = true } }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text("Table"))
        .accessibilityActions { if opens { Button("Open table") { isOpen = true } } }
        .accessibilityIdentifier("session-table")
        .fullScreenCover(isPresented: $isOpen) { SessionTablePage(rows: rows, title: title) }
    }
}

/// The table over the whole screen. Its head and its first column stay while the rest moves.
struct SessionTablePage: View {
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
                    let pinned = SessionTableGrid.Pinned(head: true, column: !typeSize.isAccessibilitySize)
                    if rows.count * (rows.first?.count ?? 0) > 400 {
                        SessionLongTable(rows: rows, least: width, pinned: pinned)
                    } else {
                        SessionTableGrid(rows: rows, least: width, pinned: pinned)
                    }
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
