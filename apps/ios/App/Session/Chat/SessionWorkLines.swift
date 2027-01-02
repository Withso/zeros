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
        let hasCounts = changes?.added != nil || changes?.removed != nil
        let layout = typeSize.isAccessibilitySize && hasCounts ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
            : AnyLayout(HStackLayout(spacing: changes == nil ? 6 : 8))
        layout {
            Text(verbatim: title)
                .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                .multilineTextAlignment(.leading)
            HStack(spacing: 8) {
                if let changes, hasCounts { counts(changes).monospacedDigit() }
                SessionLineArrow()
            }
            .layoutPriority(1)
        }
        .boardFont(16, relativeTo: .callout).boardLine(.body)
        .foregroundStyle(ZerosColor.quiet)
        .modifier(SessionLineTarget(height: 28))
    }

    private func counts(_ changes: SessionTurnFiles) -> some View {
        HStack(spacing: 5) {
            if let plus = changes.added { Text(verbatim: "+\(plus)").foregroundStyle(ZerosColor.additionText) }
            if let minus = changes.removed { Text(verbatim: "−\(minus)").foregroundStyle(ZerosColor.deletionText) }
        }
        .lineLimit(1).minimumScaleFactor(0.6)
    }
}

/// What the agent does now. It keeps its place and its mark while its words change.
struct SessionLiveLine: View {
    let live: SessionLive
    var isMain = true
    let model: SessionModel
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        // A button also when there is nothing to open: turning into one, the line would be made anew and its mark would
        // start again.
        Button { if let work = live.work { model.open(steps: work) } } label: {
            // Beside the largest words the time would leave them less than a word's width.
            let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
                : AnyLayout(HStackLayout(spacing: 10))
            HStack(spacing: 10) {
                SessionLiveMark(seed: model.key.chatID, waits: live.waits)
                layout {
                    Text(verbatim: live.text).boardFont(16, relativeTo: .callout)
                        .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                        .multilineTextAlignment(.leading)
                        .modifier(Shimmer.row)
                    HStack(spacing: 10) {
                        SessionTimeCount(since: live.since)
                        if live.work != nil {
                            SessionLineArrow().foregroundStyle(ZerosColor.quiet).padding(.leading, -4)
                        }
                    }
                }
            }
            .modifier(SessionLineTarget(height: 32))
        }
        .modifier(SessionLineButton(height: 32))
        .allowsHitTesting(live.work != nil)
        .accessibilityRemoveTraits(live.work == nil ? .isButton : [])
        .accessibilityHint(live.work == nil ? Text(verbatim: "") : Text("Shows the steps"))
        .accessibilityIdentifier("session-live")
        .modifier(SessionRunningVisibility(model: isMain ? model : nil))
    }
}

/// Compaction draws its own running mark in place of the usual live line.
struct SessionRunningVisibility: ViewModifier {
    let model: SessionModel?
    @State private var id = UUID()

    func body(content: Content) -> some View {
        if let model {
            content
                .onScrollVisibilityChange(threshold: 0.01) { model.liveLine(id, visible: $0) }
                .onDisappear { model.liveLine(id, visible: false) }
        } else {
            content
        }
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
