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
        Text(verbatim: text).boardFont(15).foregroundStyle(ZerosColor.quiet)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// A thin line across the chat with its words in the middle.
struct SessionThinLine: View {
    let line: SessionLine
    /// Since when the loader stands before the words.
    @State private var since = Date()

    var body: some View {
        HStack(spacing: 12) {
            rule
            HStack(spacing: 7) {
                if line.working { RunStream(phase: 0, since: since, side: 12) }
                Text(verbatim: line.text).boardFont(13, relativeTo: .footnote).foregroundStyle(ZerosColor.quiet)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
            // The words take the room they need, and the rules what is left.
            .layoutPriority(1)
            rule
        }
        .frame(minHeight: 24)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("chat-line")
    }

    private var rule: some View {
        Rectangle().fill(ZerosColor.ink.opacity(0.16)).frame(minWidth: 12).frame(height: 0.5).accessibilityHidden(true)
    }
}

/// The loader where messages come in: above for earlier ones, at the end for the news.
struct SessionChatLoader: View {
    let label: LocalizedStringKey
    @State private var since = Date()

    var body: some View {
        RunStream(phase: 0, since: since, side: 16)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(label)
    }
}
