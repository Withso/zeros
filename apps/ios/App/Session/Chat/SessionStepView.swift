import SwiftUI

/// One step in the sheet: its row, and under it the boxes when it is open.
struct SessionStepView: View {
    let step: SessionStep
    let isLast: Bool
    /// Nil while the step is closed.
    let boxes: [SessionBoxFace]?
    let model: SessionModel
    let tap: () -> Void
    let unfold: (Int) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            SessionStepRow(step: step, open: boxes != nil, isLast: isLast, tap: tap)
            if let boxes {
                SessionStepBoxList(boxes: boxes, model: model, unfold: unfold)
                    .padding(EdgeInsets(top: 19, leading: 26, bottom: 20, trailing: 26))
                    .transition(.opacity)
            }
        }
    }
}

/// What stands small at a row's right end.
nonisolated enum SessionStepCorner: Equatable, Sendable {
    /// It runs since then.
    case time(since: Int)
    case lines(added: Int, removed: Int)
    /// "3 of 5"
    case note(String)

    static func of(_ step: SessionStep) -> SessionStepCorner? {
        if step.state == .running { return step.startedAt.map { .time(since: $0) } }
        let added = step.added ?? 0, removed = step.removed ?? 0
        if added > 0 || removed > 0 { return .lines(added: added, removed: removed) }
        return step.note.map { .note($0) }
    }
}

nonisolated extension SessionStep.Kind {
    /// The Mac's icons.
    var icon: String {
        switch self {
        case .thought: "lucide-brain"
        case .said: "lucide-message-square"
        case .read: "lucide-file-text"
        case .picture: "lucide-image"
        case .edited: "lucide-square-pen"
        case .deleted: "lucide-trash-2"
        case .moved: "lucide-arrow-left-to-line"
        case .command: "lucide-square-terminal"
        case .searched: "lucide-search"
        case .listed: "lucide-folder"
        case .web: "lucide-globe"
        case .opened: "lucide-arrow-up-right"
        case .helper: "lucide-bot"
        case .connector: "lucide-plug"
        case .pullRequest: "lucide-git-pull-request"
        case .skill: "lucide-sparkle"
        case .tasks: "lucide-list-todo"
        case .waited: "lucide-hourglass"
        case .other: "lucide-wrench"
        }
    }
}

/// A step's row, with the short line that leads on to the next one.
private struct SessionStepRow: View {
    let step: SessionStep
    let open: Bool
    let isLast: Bool
    let tap: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .body) private var column = 18.0
    /// The mark draws its tiles on four fifths of its side.
    @ScaledMetric(relativeTo: .body) private var mark = 20.0

    private var running: Bool { step.state == .running }

    var body: some View {
        Button(action: tap) {
            HStack(spacing: 15) {
                lead.frame(width: column)
                title.frame(maxWidth: .infinity, alignment: .leading)
                if let corner = SessionStepCorner.of(step) { SessionStepCornerView(corner: corner) }
                if step.state == .failed {
                    Image("lucide-triangle-alert").boardFont(15, weight: .medium, relativeTo: .body)
                        .foregroundStyle(ZerosColor.secondary)
                        .accessibilityLabel("Failed")
                }
                Image("lucide-chevron-right").boardFont(14, weight: .medium, relativeTo: .body)
                    .foregroundStyle(ZerosColor.secondary)
                    .rotationEffect(.degrees(open ? 90 : 0))
                    .accessibilityHidden(true)
            }
            .padding(.leading, 26).padding(.trailing, 20)
            .padding(.vertical, typeSize.isAccessibilitySize ? 10 : 0)
            .frame(minHeight: 57)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .overlay(alignment: .bottomLeading) { rail }
        .accessibilityValue(open ? Text("Open") : Text("Closed"))
        .accessibilityIdentifier("step-" + step.id)
    }

    @ViewBuilder private var lead: some View {
        if running {
            PuzzleGlyph(seed: step.id, working: true, size: mark)
        } else {
            Image(step.kind.icon).boardFont(16, weight: .medium, relativeTo: .body).foregroundStyle(ZerosColor.secondary)
                .accessibilityHidden(true)
        }
    }

    @ViewBuilder private var title: some View {
        let words = Text(verbatim: running ? step.doing : step.title).font(.body)
            .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
            .multilineTextAlignment(.leading)
        if running { words.modifier(Shimmer.row) } else { words.foregroundStyle(ZerosColor.ink) }
    }

    /// Half in this row and half in the next one, or down to the first box of an open step.
    @ViewBuilder private var rail: some View {
        if !isLast || open {
            Rectangle().fill(Color("bg5")).frame(width: 1, height: open ? 21.5 : 17)
                .offset(x: 26 + column / 2 - 0.5, y: open ? 13 : 8.5)
                .accessibilityHidden(true)
                .allowsHitTesting(false)
        }
    }
}

private struct SessionStepCornerView: View {
    let corner: SessionStepCorner

    var body: some View {
        switch corner {
        case .time(let since): SessionTimeCount(since: since)
        case .note(let words):
            Text(verbatim: words).boardFont(14, relativeTo: .body).foregroundStyle(ZerosColor.quiet).lineLimit(1).fixedSize()
        case let .lines(added, removed):
            // As far apart as a space of the mono type.
            HStack(spacing: 8) {
                if added > 0 { Text(verbatim: "+\(added)").foregroundStyle(ZerosColor.additionText) }
                if removed > 0 { Text(verbatim: "−\(removed)").foregroundStyle(ZerosColor.deletionText) }
            }
            .font(ZerosType.code).lineLimit(1).fixedSize()
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text("\(added) lines added, \(removed) removed"))
        }
    }
}
