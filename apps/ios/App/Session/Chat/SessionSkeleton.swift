import SwiftUI

/// A chat that is being read for the first time: quiet bars where its messages will stand, nothing that moves. They come
/// after half a second, so that a fast chat opens without them.
struct SessionSkeleton: View {
    private let delay: Duration
    @State private var shown: Bool
    /// The one of the screen that finds the chat gives way to the chat's own: that one stands at once, so nothing blinks.
    private static var standing = 0
    private static var left = Date.distantPast

    init(delay: Duration = .milliseconds(500)) {
        self.delay = delay
        _shown = State(initialValue: Self.standing > 0 || Self.left.timeIntervalSinceNow > -0.4)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                bubble(width: 226, height: 66)
                heading(width: 132)
                lines([0.94, 1, 0.88, 0.61])
                Color.clear.frame(height: 4)
                lines([1, 0.92, 0.97, 0.44])
                bubble(width: 168, height: 44).padding(.top, 18)
                heading(width: 118)
                lines([0.98, 0.9, 0.72])
            }
            .padding(.horizontal, SessionMetrics.margin)
            .padding(.top, SessionChatMetrics.top + 6)
        }
        .scrollDisabled(true)
        .opacity(shown ? 1 : 0)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Loading")
        .accessibilityIdentifier("session-skeleton")
        .onChange(of: shown, initial: true) { _, shown in
            guard shown else { return }
            Self.standing += 1
            #if DEBUG
            if FixtureTransport.openingNews { OpeningReplies.shared.showedLines = true }
            #endif
        }
        .onDisappear {
            guard shown else { return }
            Self.standing -= 1
            Self.left = .now
        }
        .task {
            guard !shown else { return }
            try? await Task.sleep(for: delay)
            if !Task.isCancelled { shown = true }
        }
    }

    private func bubble(width: CGFloat, height: CGFloat) -> some View {
        bar(radius: SessionChatMetrics.bubbleRadius).frame(width: width, height: height).frame(maxWidth: .infinity, alignment: .trailing)
    }

    private func heading(width: CGFloat) -> some View {
        bar().frame(width: width, height: 12).padding(.top, 8).padding(.bottom, 6)
    }

    private func lines(_ widths: [CGFloat]) -> some View {
        ForEach(Array(widths.enumerated()), id: \.offset) { _, width in
            bar().frame(maxWidth: .infinity).frame(height: 12)
                .containerRelativeFrame(.horizontal, alignment: .leading) { length, _ in
                    max(0, length - 2 * SessionMetrics.margin) * width
                }
        }
    }

    private func bar(radius: CGFloat = 6) -> some View {
        RoundedRectangle(cornerRadius: radius).fill(ZerosColor.ink.opacity(0.07))
    }
}
