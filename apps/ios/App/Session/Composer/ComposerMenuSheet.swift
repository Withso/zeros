import SwiftUI

/// Apple's sheet from below, as high as what is in it: the × at the left, the title in the middle.
struct ComposerMenuSheet<Content: View>: View {
    let title: LocalizedStringKey
    @ViewBuilder let content: () -> Content
    @Environment(\.dismiss) private var dismiss
    @State private var bar: CGFloat = 0
    @State private var height: CGFloat = 300

    var body: some View {
        NavigationStack {
            ScrollView {
                content().padding(EdgeInsets(top: 8, leading: 16, bottom: 16, trailing: 16))
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
            }
            .scrollBounceBehavior(.basedOnSize)
            .composerSheetGround()
            .onGeometryChange(for: CGFloat.self) { $0.safeAreaInsets.top } action: { bar = $0 }
            .navigationTitle(title).navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .topBarLeading) { Button(role: .close, action: { dismiss() }) } }
        }
        .presentationDetents([.height(bar + height)])
        .presentationDragIndicator(.visible)
    }
}

/// Rows on one card, with a hairline between them.
struct ComposerSheetCard<Rows: View>: View {
    @ViewBuilder let rows: () -> Rows

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Group(subviews: rows()) { rows in
                ForEach(rows) { row in
                    if row.id != rows.first?.id {
                        Rectangle().fill(ZerosColor.ink.opacity(0.08)).frame(height: 0.5).padding(.leading, 16)
                    }
                    row
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ZerosColor.ink.opacity(0.06), in: .rect(cornerRadius: 26, style: .continuous))
    }
}
