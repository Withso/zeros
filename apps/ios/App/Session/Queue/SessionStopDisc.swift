import SwiftUI

/// Stop beside Send while the agent works: a quiet disc with a light square, so that Send stays the only bright one. The
/// loader takes the square's place until the agent has really stopped.
struct SessionStopDisc: View {
    let state: ChatSender.StopState
    var side: CGFloat = 42
    let action: () -> Void

    var body: some View {
        let stopping = state == .stopping
        Button(action: action) {
            mark(stopping)
                .frame(width: side, height: side)
                .background(ZerosColor.ink.opacity(0.10), in: .circle)
                .frame(width: 44, height: 44)
                .contentShape(.circle)
        }
        .buttonStyle(SessionStopStyle())
        .disabled(stopping)
        .keyboardShortcut(".", modifiers: .command)
        .accessibilityLabel(stopping ? Text("Stopping") : Text("Stop"))
        .accessibilityIdentifier("stop")
    }

    @ViewBuilder private func mark(_ stopping: Bool) -> some View {
        if stopping {
            // The live line carries the motion until the worker confirms Stop.
            RunStream(phase: 0, since: nil, side: 15)
        } else {
            RoundedRectangle(cornerRadius: 2.5).fill(ZerosColor.ink).frame(width: 11, height: 11)
        }
    }
}

/// Apple's plain style also dims a disabled button, and the loader has to stay as clear as everywhere else.
private struct SessionStopStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.opacity(configuration.isPressed ? 0.6 : 1)
    }
}

/// The answer to a Stop didn't come back. Check only asks the server; it doesn't stop again.
struct SessionStopCard: View {
    static var title: String { String(localized: "Not sure if it stopped") }

    let message: String
    let checking: Bool
    let check: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        SessionCard(radius: SessionCardMetrics.smallRadius,
                    padding: EdgeInsets(top: 10, leading: 16, bottom: 10, trailing: 10)) {
            let layout = typeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))
            layout {
                SessionFailureLabel {
                    Text(verbatim: message).boardFont(16, weight: .medium, relativeTo: .callout)
                        .foregroundStyle(ZerosColor.deletionText)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                SessionQueueButton(title: String(localized: "Check"), busy: checking, id: "check-stop", action: check)
            }
        }
        .accessibilityIdentifier("stop-card")
    }
}
