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
        // The board's 326 of a sheet's 786 points: as high on the glass as on a whole screen.
        .environment(\.quietLinePlace, 326 / 786)
        .presentationDetents(detents)
        // At every height the solid ground Apple gives a full sheet, #1c1c1e. Half high its glass lets the chat shine
        // through the grey words.
        .presentationBackground(Color(red: 28 / 255, green: 28 / 255, blue: 30 / 255))
        .presentationDragIndicator(.visible)
    }
}
