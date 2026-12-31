import SwiftUI

/// A finished group of steps: one grey line that opens the sheet.
struct SessionWorkLine: View {
    let work: SessionWork
    let changes: SessionTurnFiles?
    let model: SessionModel

    var body: some View {
        Button { model.open(steps: work) } label: {
            SessionDisclosureLine(title: changes?.title ?? work.title, changes: changes)
        }
        .modifier(SessionLineButton(height: 28))
        .accessibilityLabel(Text(verbatim: changes?.spoken ?? work.title))
        .accessibilityHint("Shows the steps")
        .accessibilityIdentifier("work-" + work.id)
    }
}

struct SessionDisclosureLine: View {
    let title: String
    var changes: SessionTurnFiles?
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        HStack(spacing: changes == nil ? 6 : 8) {
            let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
                : AnyLayout(HStackLayout(spacing: 8))
            layout {
                Text(verbatim: title)
                    .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                    .multilineTextAlignment(.leading)
                if let changes, changes.added != nil || changes.removed != nil {
                    counts(changes).monospacedDigit().layoutPriority(1)
                }
            }
            SessionLineArrow()
        }
        .boardFont(16, relativeTo: .callout).boardLine(.body)
        .foregroundStyle(ZerosColor.quiet)
        .modifier(SessionLineTarget(height: 28))
    }

    private func counts(_ changes: SessionTurnFiles) -> some View {
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
            : AnyLayout(HStackLayout(spacing: 5))
        return layout {
            if let plus = changes.added { Text(verbatim: "+\(plus)").foregroundStyle(ZerosColor.additionText) }
            if let minus = changes.removed { Text(verbatim: "−\(minus)").foregroundStyle(ZerosColor.deletionText) }
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}

/// What the agent does now. It keeps its place and its mark while its words change.
struct SessionLiveLine: View {
    let live: SessionLive
    var isMain = true
    @State private var visibilityID = UUID()
    let model: SessionModel
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        // A button also when there is nothing to open: turning into one, the line would be made anew and its mark would
        // start again.
        Button { if let work = live.work { model.open(steps: work) } } label: {
            HStack(spacing: 10) {
                SessionLiveMark(seed: model.key.chatID, waits: live.waits)
                Text(verbatim: live.text).boardFont(16, relativeTo: .callout)
                    .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                    .multilineTextAlignment(.leading)
                    .modifier(Shimmer.row)
                SessionTimeCount(since: live.since)
                if live.work != nil {
                    SessionLineArrow().foregroundStyle(ZerosColor.quiet).padding(.leading, -4)
                }
            }
            .modifier(SessionLineTarget(height: 32))
        }
        .modifier(SessionLineButton(height: 32))
        .allowsHitTesting(live.work != nil)
        .accessibilityRemoveTraits(live.work == nil ? .isButton : [])
        .accessibilityHint(live.work == nil ? Text(verbatim: "") : Text("Shows the steps"))
        .accessibilityIdentifier("session-live")
        .onScrollVisibilityChange(threshold: 0.01) { visible in
            if isMain { model.liveLine(visibilityID, visible: visible) }
        }
        .onDisappear { if isMain { model.liveLine(visibilityID, visible: false) } }
    }
}

/// The agent's mark while it works, the loader while something is waited for.
private struct SessionLiveMark: View {
    let seed: String
    let waits: Bool
    @State private var since = Date()
    /// The mark draws its tiles on four fifths of its side.
    @ScaledMetric(relativeTo: .callout) private var mark = 20.0
    @ScaledMetric(relativeTo: .callout) private var loader = 15.0
    @ScaledMetric(relativeTo: .callout) private var column = 18.0

    var body: some View {
        Group {
            if waits {
                RunStream(phase: 0, since: since, side: loader)
            } else {
                PuzzleGlyph(seed: seed, working: true, size: mark)
            }
        }
        .frame(width: column)
    }
}

private struct SessionLineArrow: View {
    var body: some View {
        Image("lucide-chevron-right").boardFont(13, weight: .medium, relativeTo: .callout).accessibilityHidden(true)
    }
}

/// A line lower than a finger, inside a target of 44 points. `SessionLineButton` takes the added height away again, so
/// the lines around it stay where they are.
private struct SessionLineTarget: ViewModifier {
    let height: CGFloat

    func body(content: Content) -> some View {
        content.frame(minHeight: height).padding(.vertical, (44 - height) / 2).contentShape(.rect)
    }
}

struct SessionLineButton: ViewModifier {
    let height: CGFloat

    func body(content: Content) -> some View {
        content.buttonStyle(.plain).padding(.vertical, (height - 44) / 2)
    }
}
