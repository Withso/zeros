import SwiftUI

/// How long something runs or ran: "4s", "1m 20s", "2m 04s", "1h 05m".
nonisolated enum SessionTimeWords {
    /// A time below zero, from a phone whose clock is behind the workspace's, reads as its beginning.
    static func text(milliseconds: Int) -> String {
        let seconds = max(0, milliseconds) / 1000
        if seconds < 60 { return "\(seconds)s" }
        if seconds < 3600 { return "\(seconds / 60)m " + two(seconds % 60) + "s" }
        return "\(seconds / 3600)h " + two(seconds / 60 % 60) + "m"
    }

    /// The same for VoiceOver: "1 minute, 20 seconds".
    static func spoken(milliseconds: Int) -> String {
        Duration.seconds(max(0, milliseconds) / 1000).formatted(.units(allowed: [.hours, .minutes, .seconds], width: .wide))
    }

    private static func two(_ number: Int) -> String { number < 10 ? "0\(number)" : "\(number)" }
}

/// A running time in small Geist Mono. It counts by itself, second by second, so what stands around it isn't drawn again.
/// Nothing stands there when its start isn't known.
struct SessionTimeCount: View {
    /// When it began and ended, in milliseconds since 1970. Without an end it counts on.
    let since: Int?
    var until: Int?
    var size: CGFloat = 13
    var color: Color = ZerosColor.quiet

    var body: some View {
        if let since {
            if let until {
                words(until - since)
            } else {
                // From its own start, so that it changes when its second is over and not somewhere in it.
                TimelineView(.periodic(from: Date(timeIntervalSince1970: Double(since) / 1000), by: 1)) { context in
                    words(Int((context.date.timeIntervalSince1970 * 1000).rounded()) - since)
                }
                .accessibilityAddTraits(.updatesFrequently)
            }
        }
    }

    private func words(_ milliseconds: Int) -> some View {
        Text(verbatim: SessionTimeWords.text(milliseconds: milliseconds))
            .font(.custom("GeistMono-Regular", size: size, relativeTo: .footnote))
            .foregroundStyle(color)
            .lineLimit(1).fixedSize()
            .accessibilityLabel(Text(verbatim: SessionTimeWords.spoken(milliseconds: milliseconds)))
    }
}
