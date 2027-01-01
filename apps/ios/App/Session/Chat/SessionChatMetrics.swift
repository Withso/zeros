import SwiftUI

/// The chat's own distances, in points at the default text size.
enum SessionChatMetrics {
    /// Under Apple's bar, which itself ends 10 points under its buttons.
    static let top: CGFloat = 4
    /// The last line above the message field, together with the dock's own margin.
    static let bottom: CGFloat = 8
    /// Between two things in the chat.
    static let gap: CGFloat = 12
    static let gapLarge: CGFloat = 16
    static let bubbleRadius: CGFloat = 20
    static let bubbleRadiusLarge: CGFloat = 26
    static let bubbleWidth: CGFloat = 300
}

/// One quiet line of the chat itself, as "Stopped by you".
struct SessionQuietLine: View {
    let text: String

    var body: some View {
        Text(verbatim: text).boardFont(13, relativeTo: .footnote).foregroundStyle(ZerosColor.quiet)
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
            .boardLine(.footnote).padding(.vertical, 3)
            .frame(maxWidth: .infinity)
    }
}

struct SessionThinLine: View {
    let line: SessionLine
    /// Since when the loader stands before the words.
    @State private var since = Date()

    var body: some View {
        HStack(spacing: 7) {
            if line.working { RunStream(phase: 0, since: since, side: 12) }
            Text(verbatim: line.text).boardFont(13, relativeTo: .footnote).foregroundStyle(ZerosColor.quiet)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
        }
        .boardLine(.footnote).padding(.vertical, 3)
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("chat-line")
    }
}

/// The loader where messages come in: above for earlier ones, at the end for the news.
struct SessionChatLoader: View {
    let label: LocalizedStringKey
    @Environment(\.sessionLoaderMoves) private var moves
    @State private var since = Date()

    var body: some View {
        RunStream(phase: 0, since: moves ? since : nil, side: 16)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(label)
    }
}
