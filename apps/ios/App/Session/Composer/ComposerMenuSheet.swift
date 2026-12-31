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
