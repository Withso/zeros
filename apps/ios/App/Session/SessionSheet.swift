import SwiftUI

/// The frame of everything that opens from below in a session: Apple's sheet, half high and pulled up for more, with the
/// title in the middle and Apple's round close button at its left.
struct SessionSheet<Content: View>: View {
    let title: String
    var detents: Set<PresentationDetent> = [.medium, .large]
    @ViewBuilder let content: () -> Content
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            content()
                .navigationTitle(title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        Button(role: .close) { dismiss() }
                    }
                }
        }
        .presentationDetents(detents)
        .presentationDragIndicator(.visible)
    }
}
