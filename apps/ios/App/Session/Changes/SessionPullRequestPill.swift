import SwiftUI
import ZerosCore

/// One line about the workspace's changes and their pull request, with its next step beside it. The line opens the
/// pull request, or the changed files while there is none. While the agent works they still change, so the line waits for
/// the end of the turn; the "…" menu opens both at any time.
struct SessionPullRequestPill: SessionDockCard {
    let model: SessionModel
    @Environment(\.dynamicTypeSize) private var typeSize

    static func isShown(_ model: SessionModel) -> Bool { !model.isWorking && model.pullRequestFace != nil }

    var body: some View {
        if let face = model.pullRequestFace {
            let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: SessionMetrics.dockGap))
                : AnyLayout(HStackLayout(spacing: SessionMetrics.dockGap))
            layout {
                line(face)
                if let step = face.step { button(step) }
            }
        }
    }

    private func line(_ face: SessionPullRequestFace) -> some View {
        Button { model.work.pull?.stage == nil ? model.showChanges() : model.showPullRequest() } label: {
            HStack(spacing: 9) {
                Image(face.icon).boardFont(17, relativeTo: .callout).foregroundStyle(face.tone.color).accessibilityHidden(true)
                SessionPullRequestWords(face: face)
                Spacer(minLength: 0)
            }
            .padding(.leading, 14).padding(.trailing, 16).padding(.vertical, 6)
        }
        .buttonStyle(SessionPillStyle())
        .accessibilityLabel(face.number.map { Text("\(face.words), number \(String($0))") } ?? Text(verbatim: face.words))
        .accessibilityHint(model.work.pull?.stage == nil ? "Shows the changed files" : "Shows the pull request")
        .accessibilityIdentifier("session-pull-request")
    }

    private func button(_ step: SessionPullRequestFace.Step) -> some View {
        Button { model.takeNextStep() } label: {
            Text(verbatim: step.title).font(.callout.weight(.semibold))
                .foregroundStyle(step == .merge ? ZerosColor.canvas : ZerosColor.ink)
                .fixedSize()
                .padding(.horizontal, 18).padding(.vertical, 6)
        }
        .buttonStyle(SessionPillStyle(bright: step == .merge))
        .fixedSize(horizontal: !typeSize.isAccessibilitySize, vertical: false)
        .disabled(model.work.pulls.contains(where: \.giving))
        .accessibilityIdentifier("session-pull-request-step")
    }
}

/// The words with the number behind them, where there is room for it.
private struct SessionPullRequestWords: View {
    let face: SessionPullRequestFace

    var body: some View {
        if let number = face.number {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: 9) {
                    words.lineLimit(1)
                    Text(verbatim: "#\(number)").font(.subheadline).foregroundStyle(ZerosColor.secondary).lineLimit(1)
                }
                whole
            }
        } else {
            whole
        }
    }

    /// In as many lines as it takes.
    private var whole: some View { words.multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true) }

    private var words: some View { Text(verbatim: face.words).font(.callout).foregroundStyle(ZerosColor.ink) }
}

/// A capsule at least 44 high: glass, or white for the one step that finishes the work. The glass stands behind the
/// words, for the reason `SessionCard` gives.
struct SessionPillStyle: ButtonStyle {
    var bright = false
    var radius: CGFloat = 22
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .frame(maxWidth: .infinity, minHeight: 44)
            .background {
                if bright { Capsule().fill(ZerosColor.ink) } else { SessionCardGlass(radius: radius) }
            }
            .contentShape(.rect(cornerRadius: radius))
            .opacity(!enabled ? 0.5 : configuration.isPressed ? 0.7 : 1)
    }
}
