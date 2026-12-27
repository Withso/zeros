import SwiftUI

/// Helpers and commands that go on while you talk with the agent.
struct SessionBackgroundCard: SessionDockCard {
    let model: SessionModel
    @Environment(\.sessionCardForm) private var form
    /// Opened by a tap although the dock keeps it small, until you write again.
    @State private var raised = false
    /// The last rows, for the moment in which the card leaves with its last one.
    @State private var last = SessionBackgroundRows()

    static func isShown(_ model: SessionModel) -> Bool { !model.backgroundRows.isEmpty }

    private var open: Bool { form == .full ? !model.chat.background.folded : raised }

    var body: some View {
        let rows = model.backgroundRows
        SessionBackgroundCardBody(rows: rows.isEmpty ? last : rows, form: form, open: open, toggle: toggle) { row in
            switch row.opens {
            case .helper(let id): model.open(helper: id)
            case .task(let id): model.open(task: id)
            case .nothing: break
            }
        }
        .animation(.snappy(duration: 0.25), value: rows.ids)
        .onChange(of: rows, initial: true) { if !rows.isEmpty { last = rows } }
        .onChange(of: form) { raised = false }
        .onChange(of: model.fieldFocused) { if model.fieldFocused { raised = false } }
    }

    private func toggle() {
        let opening = !open
        withAnimation(.snappy) {
            if form == .full || opening { model.chat.background.folded = !opening }
            if form != .full { raised = opening }
        }
        // The rows need the keyboard's room.
        if form != .full, opening { model.fieldFocused = false }
    }
}

struct SessionBackgroundCardBody: View {
    let rows: SessionBackgroundRows
    let form: SessionCardForm
    let open: Bool
    let toggle: () -> Void
    let choose: (SessionBackgroundRows.Row) -> Void
    @ScaledMetric(relativeTo: .callout) private var row: CGFloat = 57

    var body: some View {
        SessionCard(radius: radius, spacing: 0, padding: EdgeInsets()) {
            // One piece while the card folds: its rows go along with the head, and end where the card does.
            VStack(spacing: 0) {
                head
                if open { list.transition(.asymmetric(insertion: .opacity, removal: .opacity.animation(.easeOut(duration: 0.12)))) }
            }
            .clipShape(.rect(cornerRadius: radius))
            .geometryGroup()
        }
        .accessibilityIdentifier("background-card")
    }

    /// Four rows stand there whole. Of a fifth you see the beginning, so that it is clear that the card scrolls.
    private var list: some View {
        ScrollView {
            VStack(spacing: 0) {
                lines(rows.agents, agents: true)
                if !rows.agents.isEmpty, !rows.tasks.isEmpty { second }
                lines(rows.tasks, agents: false)
            }
            .padding(.bottom, 6)
        }
        .scrollBounceBehavior(.basedOnSize)
        .frame(maxHeight: min(row * 4.5 + (rows.agents.isEmpty || rows.tasks.isEmpty ? 0 : 36), 340)).fixedSize(horizontal: false, vertical: true)
        .padding(.top, -2)
    }

    private var radius: CGFloat {
        if open { return SessionCardMetrics.radius }
        return switch form {
        case .full: SessionCardMetrics.radius
        case .small: SessionCardMetrics.smallRadius
        case .line: 22
        }
    }

    private var title: String {
        SessionHelperWords.background(agents: rows.agents.count, tasks: rows.tasks.count, folded: !open)
    }

    private var head: some View {
        let line = form == .line && !open
        return Button(action: toggle) {
            HStack(spacing: 8) {
                Group {
                    if line {
                        Text(verbatim: title).boardFont(15).foregroundStyle(ZerosColor.secondary)
                    } else {
                        Text(verbatim: title).boardFont(16, weight: .semibold, relativeTo: .callout).foregroundStyle(ZerosColor.ink)
                    }
                }
                .contentTransition(.numericText())
                .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                Image(open ? "lucide-chevron-down" : "lucide-chevron-up").font(.footnote).foregroundStyle(ZerosColor.quiet)
            }
            .frame(minHeight: line ? 24 : 28)
            .padding(.top, line ? 10 : 12).padding(.bottom, line ? 10 : open ? 4 : 12)
            .padding(.leading, 16).padding(.trailing, line ? 16 : 14)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: title))
        .accessibilityValue(open ? "Expanded" : "Collapsed")
        .accessibilityIdentifier("background-head")
    }

    /// Agents and commands in one card: the second kind has a title of its own, and the arrow at the top folds both.
    private var second: some View {
        Text(verbatim: SessionHelperWords.tasks(rows.tasks.count)).boardFont(16, weight: .semibold, relativeTo: .callout)
            .foregroundStyle(ZerosColor.ink)
            .contentTransition(.numericText())
            .frame(maxWidth: .infinity, minHeight: 28, alignment: .leading)
            .padding(.horizontal, 16).padding(.top, 8)
            .accessibilityAddTraits(.isHeader)
            .accessibilityIdentifier("background-second-head")
    }

    private func lines(_ rows: [SessionBackgroundRows.Row], agents: Bool) -> some View {
        ForEach(rows) { row in
            Group {
                if row.opens == .nothing {
                    line(row, agents: agents).accessibilityElement(children: .ignore)
                } else {
                    Button { choose(row) } label: { line(row, agents: agents) }.buttonStyle(.plain)
                }
            }
            .accessibilityLabel(Text(verbatim: row.name))
            .accessibilityValue(Text(verbatim: row.line))
            .accessibilityIdentifier("background-" + row.id)
            .transition(.opacity)
        }
    }

    private func line(_ row: SessionBackgroundRows.Row, agents: Bool) -> some View {
        SessionHelperRow(name: row.name, line: row.line, since: row.since, onGlass: true, opens: row.opens != .nothing) {
            if agents { SessionAgentMark(seed: row.id) } else { SessionQueueLoader(side: 14) }
        }
        .padding(.vertical, 8).padding(.leading, 16).padding(.trailing, 14)
        .contentShape(.rect)
    }
}
