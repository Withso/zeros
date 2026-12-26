import SwiftUI

/// The way back to the newest message, over the chat and above the message field: a round button, or a pill with words
/// when something new came while you read further up.
struct SessionJumpButton: View {
    let isNews: Bool
    let jump: () -> Void

    var body: some View {
        if isNews { pill } else { round }
    }

    private var round: some View {
        Button(action: jump) {
            Image("lucide-arrow-down").font(.title3).foregroundStyle(ZerosColor.ink)
                .frame(width: 44, height: 44).contentShape(.circle)
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: .circle)
        // Bar buttons don't grow with the text size either.
        .dynamicTypeSize(...DynamicTypeSize.large)
        .padding(.trailing, 16).padding(.bottom, 6)
        .frame(maxWidth: .infinity, alignment: .trailing)
        .accessibilityLabel("Latest message")
        .accessibilityIdentifier("jump-latest")
    }

    private var pill: some View {
        Button(action: jump) {
            HStack(spacing: 8) {
                Text("New activity").font(.subheadline.weight(.medium))
                Image("lucide-arrow-down").boardFont(14, weight: .medium).accessibilityHidden(true)
            }
            .foregroundStyle(ZerosColor.ink)
            .padding(.horizontal, 18)
            .frame(minHeight: 36)
            .glassEffect(.regular.interactive(), in: .capsule)
            // Lower than a touch target by itself.
            .padding(.vertical, 4).contentShape(.rect)
        }
        .buttonStyle(.plain)
        .padding(.bottom, 4)
        .accessibilityHint("Goes to the latest message")
        .accessibilityIdentifier("new-activity")
    }
}
