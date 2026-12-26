import SwiftUI

/// The mark before a helper: Home's moving mark while it works, a tick, or a red cross.
struct SessionHelperMark: View {
    let id: String
    let state: SessionState

    var body: some View {
        switch state {
        case .running: SessionAgentMark(seed: id)
        case .done: Image("lucide-check").font(.subheadline).foregroundStyle(ZerosColor.secondary)
        case .failed: Image("lucide-x").font(.subheadline).foregroundStyle(ZerosColor.deletionText)
        }
    }
}

/// Home's mark of a working agent, in the size and the one grey of a card's row.
struct SessionAgentMark: View {
    let seed: String
    /// The mark's tiles fill three quarters of it, so this draws the 15 points of the frames.
    @ScaledMetric(relativeTo: .callout) private var side: CGFloat = 20

    var body: some View {
        PuzzleGlyph(seed: seed, working: true, size: side, tint: ZerosColor.secondary)
            .frame(width: side, height: side)
            .accessibilityHidden(true)
    }
}

/// One helper or task in a card: its mark, its name over what it does now, how long it has taken, and an arrow. The time
/// goes under the words at the largest text sizes.
struct SessionHelperRow<Mark: View>: View {
    let name: String
    let line: String?
    var bad = false
    let since: Int?
    var until: Int?
    /// The quiet grey is too faint for small words on glass.
    var onGlass = false
    var opens = true
    @ViewBuilder let mark: Mark
    @ScaledMetric(relativeTo: .callout) private var lead: CGFloat = 18
    @ScaledMetric(relativeTo: .callout) private var high: CGFloat = 22
    @Environment(\.dynamicTypeSize) private var typeSize

    private var quiet: Color { onGlass ? ZerosColor.secondary : ZerosColor.quiet }

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            mark.frame(width: lead, height: high).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 0) {
                Text(verbatim: name).boardFont(16, relativeTo: .callout).foregroundStyle(ZerosColor.ink)
                    .frame(minHeight: high)
                if let line {
                    Text(verbatim: line).boardFont(14).foregroundStyle(bad ? ZerosColor.deletionText : quiet)
                        .frame(minHeight: 19)
                }
                if typeSize.isAccessibilitySize { time.padding(.top, 2) }
            }
            .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
            .multilineTextAlignment(.leading)
            .frame(maxWidth: .infinity, alignment: .leading)
            HStack(spacing: 6) {
                if !typeSize.isAccessibilitySize { time }
                if opens { RowChevron() }
            }
            .frame(minHeight: high)
        }
        .contentShape(.rect)
    }

    private var time: some View { SessionTimeCount(since: since, until: until, size: 12, color: quiet) }
}

/// Opens a helper's page from inside another one: on top of it, so that going back leads to the first.
struct SessionHelperOpening {
    let open: @MainActor (String) -> Void
}

private struct SessionHelperOpeningKey: EnvironmentKey {
    static let defaultValue: SessionHelperOpening? = nil
}

extension EnvironmentValues {
    var sessionHelperOpening: SessionHelperOpening? {
        get { self[SessionHelperOpeningKey.self] }
        set { self[SessionHelperOpeningKey.self] = newValue }
    }
}
