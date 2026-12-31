import SwiftUI

/// What went wrong, as a card above the message field: the words, and at most one button that helps.
struct SessionTroubleCard: View {
    let trouble: SessionTrouble
    /// What the button asked for is under way.
    let working: Bool
    let act: (SessionTrouble.Action) -> Void
    /// Puts the card away, where that is offered.
    let close: (() -> Void)?
    /// What "Choose a model" opens; `act` hears of it once you chose.
    var models: SessionModelChoice?
    let waiting: String?
    let openQueue: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.sessionCardForm) private var form

    var body: some View {
        // Once a limit's time has come, the card offers to try again.
        TimelineView(.everyMinute) { context in
            if trouble.kind == .workLost, form == .full { large(now: context.date) } else { small(now: context.date) }
        }
        .accessibilityIdentifier("trouble-card")
    }

    // MARK: One line and its button

    private func small(now: Date) -> some View {
        let action = trouble.action(now: now), under = typeSize.isAccessibilitySize
        return SessionCard(radius: SessionCardMetrics.smallRadius, spacing: 8, padding: padding(button: action != nil)) {
            HStack(spacing: 0) {
                HStack(spacing: 8) {
                    words(now: now, title: 16, weight: .medium, detail: 14, spacing: 1)
                    if let action, !under { button(action, small: true) }
                }
                if let close { closeButton(close) }
            }
            if let action, under { button(action, small: true) }
        }
    }

    /// The × brings its own room at the right.
    private func padding(button: Bool) -> EdgeInsets {
        let vertical: CGFloat = button ? 10 : 12
        let trailing: CGFloat = close != nil ? 0 : button ? 10 : 14
        return EdgeInsets(top: vertical, leading: 16, bottom: vertical, trailing: trailing)
    }

    private func closeButton(_ close: @escaping () -> Void) -> some View {
        Button(action: close) {
            Image("lucide-x").font(.subheadline.weight(.medium)).foregroundStyle(ZerosColor.secondary)
                .frame(width: 44, height: 44).contentShape(.rect)
        }
        .buttonStyle(.plain)
        // A full-size target that doesn't make the card higher.
        .padding(.vertical, -4)
        .accessibilityLabel("Close")
        .accessibilityIdentifier("trouble-close")
    }

    // MARK: Lost work

    private func large(now: Date) -> some View {
        SessionCard {
            words(now: now, title: 17, weight: .semibold, detail: 15, spacing: 4)
            if let action = trouble.action(now: now) { button(action, small: false) }
        }
    }

    // MARK: Parts

    @ViewBuilder private func words(now: Date, title: CGFloat, weight: Font.Weight, detail: CGFloat, spacing: CGFloat) -> some View {
        let label = VStack(alignment: .leading, spacing: spacing) {
            Text(verbatim: trouble.title).boardFont(title, weight: weight, relativeTo: .callout)
                .foregroundStyle(trouble.isHint ? ZerosColor.ink : ZerosColor.deletionText)
                .fixedSize(horizontal: false, vertical: true)
            if let waiting {
                HStack(spacing: 6) {
                    Text(verbatim: waiting).boardFont(detail).fixedSize(horizontal: false, vertical: true)
                    Image("lucide-chevron-up").font(.footnote).accessibilityHidden(true)
                }
                .foregroundStyle(ZerosColor.secondary)
            }
            if form != .line, waiting == nil || trouble.kind != .stopped, let line = trouble.detail(now: now) {
                Text(verbatim: line).boardFont(detail).foregroundStyle(ZerosColor.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        if waiting != nil {
            Button(action: openQueue) {
                label.frame(minHeight: 44).contentShape(.rect)
            }
            .buttonStyle(.plain)
            .multilineTextAlignment(.leading)
            .accessibilityHint("Shows queued messages")
            .accessibilityIdentifier("waiting-messages")
        } else {
            label
        }
    }

    /// The button keeps its room while the loader stands in it, so the words don't move.
    private func button(_ action: SessionTrouble.Action, small: Bool) -> some View {
        let title = Text(verbatim: action.title)
        return Group {
            if case .chooseModel = action, let models {
                SessionModelPick(title: title, choice: models, id: "trouble-act")
            } else {
                SessionCardButton(title: title, bright: !small, small: small, id: "trouble-act") { act(action) }
            }
        }
        .opacity(working ? 0 : 1)
        .overlay { if working { SessionTroubleLoader() } }
    }
}

/// The loader, from the moment it appears.
private struct SessionTroubleLoader: View {
    @State private var since = Date()

    var body: some View {
        RunStream(phase: 0, since: since)
            .frame(width: 44, height: 36)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Working")
    }
}
