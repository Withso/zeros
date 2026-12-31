import SwiftUI
import ZerosCore

struct SessionPullRequestPill: SessionDockCard {
    let model: SessionModel
    static func isShown(_ model: SessionModel) -> Bool { !model.isWorking && model.pullRequestFace != nil }

    var body: some View {
        if let face = model.pullRequestFace {
            line(face)
        }
    }

    private func line(_ face: SessionPullRequestFace) -> some View {
        Button { model.showPullRequest() } label: {
            HStack(spacing: 9) {
                Image(face.icon).boardFont(17, relativeTo: .callout).foregroundStyle(face.tone.color).accessibilityHidden(true)
                SessionPullRequestWords(face: face)
                Spacer(minLength: 0)
            }
            .padding(.leading, 14).padding(.trailing, 16).padding(.vertical, 6)
        }
        .buttonStyle(SessionPillStyle())
        .accessibilityLabel(face.number.map { Text("\(face.words), number \(String($0))") } ?? Text(verbatim: face.words))
        .accessibilityHint("Shows workspace status")
        .accessibilityIdentifier("session-pull-request")
    }
}

/// The words with the number behind them, where there is room for it.
private struct SessionPullRequestWords: View {
    let face: SessionPullRequestFace

    var body: some View {
        if let number = face.number {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: 9) {
                    words
                    Text(verbatim: "#\(number)").font(.subheadline).foregroundStyle(ZerosColor.secondary).lineLimit(1)
                }
                words
            }
        } else {
            words
        }
    }

    private var words: some View {
        Text(verbatim: face.words).font(.callout).foregroundStyle(ZerosColor.ink).lineLimit(1)
    }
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
