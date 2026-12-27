import SwiftUI

/// Helper agents in the chat, one or several, each with its own way in.
struct SessionHelpersCard: View {
    let helpers: SessionHelpers
    let model: SessionModel
    @Environment(\.sessionHelperOpening) private var opening
    @ScaledMetric(relativeTo: .callout) private var lead: CGFloat = 18

    private var several: Bool { helpers.helpers.count > 1 }

    var body: some View {
        VStack(spacing: 0) {
            if several {
                head
                SessionHairline()
            }
            ForEach(helpers.helpers) { helper in
                if helper.id != helpers.helpers.first?.id { SessionHairline().padding(.leading, lead + 12) }
                row(helper)
            }
        }
        .padding(.horizontal, 14).padding(.vertical, several ? 4 : 2)
        .background(ZerosColor.surface, in: shape)
        .overlay { shape.strokeBorder(ZerosColor.ink.opacity(0.08), lineWidth: 0.5) }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("helpers-card")
    }

    private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: 20, style: .continuous) }

    private var head: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 10) {
                title
                Spacer(minLength: 0)
                summary
            }
            VStack(alignment: .leading, spacing: 2) {
                title
                summary
            }
            .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 8)
        }
        .frame(minHeight: 42)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
        .accessibilityIdentifier("helpers-head")
    }

    private var title: some View {
        Text(verbatim: SessionHelperWords.title(helpers.helpers.count)).boardFont(15, weight: .medium)
            .foregroundStyle(ZerosColor.secondary)
    }

    private var summary: some View {
        Text(verbatim: SessionHelperWords.summary(helpers.helpers.map(\.state))).boardFont(14)
            .foregroundStyle(ZerosColor.quiet)
    }

    private func row(_ helper: SessionHelper) -> some View {
        Button {
            if let opening { opening.open(helper.id) } else { model.open(helper: helper.id) }
        } label: {
            SessionHelperRow(name: helper.name, line: helper.line, bad: helper.state == .failed,
                             // One that is over says how long it took, and nothing when its end isn't known.
                             since: helper.state == .running || helper.endedAt != nil ? helper.startedAt : nil,
                             until: helper.state == .running ? nil : helper.endedAt) {
                SessionHelperMark(id: helper.id, state: helper.state)
            }
            .padding(.vertical, 10).padding(.horizontal, 2)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: helper.name))
        .accessibilityValue(Text(verbatim: [SessionHelperWords.state(helper.state), helper.line].compactMap { $0 }.joined(separator: ", ")))
        .accessibilityIdentifier("helper-" + helper.id)
    }
}
