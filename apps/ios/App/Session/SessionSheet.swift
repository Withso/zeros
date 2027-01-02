import SwiftUI

/// The frame of everything that opens from below in a session: Apple's sheet, half high and pulled up for more, with the
/// title in the middle and Apple's round close button at its left.
struct SessionSheet<Content: View>: View {
    let title: String
    var detents: Set<PresentationDetent> = [.medium, .large]
    /// At every height the solid ground Apple gives a full sheet, #1c1c1e. Half high its glass lets the chat shine
    /// through the grey words.
    var ground = Color.sessionSheet
    /// The content says itself where it ends under the title, or never passes it.
    var endsItself = false
    @ViewBuilder let content: () -> Content
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Group { if endsItself { content() } else { content().endsUnderTitle(ground) } }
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
        .presentationBackground(ground)
        .presentationDragIndicator(.visible)
    }
}

extension Color {
    static let sessionSheet = Color(red: 28 / 255, green: 28 / 255, blue: 30 / 255)
}

extension View {
    /// For what scrolls under a bar with a title. `ground` is the page's own.
    func endsUnderTitle(_ ground: Color = .sessionSheet) -> some View {
        // iOS 27 draws a lighter band with a line under the bar otherwise.
        scrollEdgeEffectStyle(.soft, for: .top).overlay { SessionTitleGround(color: ground) }
    }
}

/// What scrolls ends under the title, as on the boards. Apple's own edge only blurs what passes behind the bar, so large
/// words stay readable between those of the title, and on iOS 27 an app built with Xcode 26 gets no blur at all there.
private struct SessionTitleGround: View {
    private static let fade: CGFloat = 14
    let color: Color

    var body: some View {
        GeometryReader { space in
            VStack(spacing: 0) {
                // The fade ends where the first line begins, so that nothing at rest is under it.
                color.frame(height: max(0, space.safeAreaInsets.top + SessionChatMetrics.top - Self.fade))
                LinearGradient(colors: [color, color.opacity(0)], startPoint: .top, endPoint: .bottom).frame(height: Self.fade)
                Spacer(minLength: 0)
            }
            // A row of photos runs into the margins beside the notch.
            .ignoresSafeArea(edges: [.top, .horizontal])
        }
        .allowsHitTesting(false).accessibilityHidden(true)
    }
}
