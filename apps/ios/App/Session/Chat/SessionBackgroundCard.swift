import SwiftUI

struct SessionBackgroundPill: View {
    let rows: SessionBackgroundRows
    let moving: Bool
    let open: () -> Void
    @State private var since = Date()

    private var words: String {
        var parts: [String] = []
        if !rows.agents.isEmpty { parts.append(sessionCounted("^[\(rows.agents.count) agent](inflect: true)")) }
        if !rows.tasks.isEmpty { parts.append(sessionCounted("^[\(rows.tasks.count) task](inflect: true)")) }
        return parts.joined(separator: ", ")
    }

    var body: some View {
        Button(action: open) {
            HStack(spacing: 6) {
                RunStream(phase: 0, since: moving ? since : nil, side: 14)
                ViewThatFits(in: .horizontal) {
                    Text(verbatim: words).fixedSize()
                    Text(verbatim: (rows.agents.count + rows.tasks.count).formatted())
                }
            }
        }
        .buttonStyle(SessionPillStyle())
        .accessibilityLabel(Text(verbatim: SessionHelperWords.background(agents: rows.agents.count, tasks: rows.tasks.count, folded: true)))
        .accessibilityValue("Collapsed")
        .accessibilityIdentifier("background-head")
    }
}

struct SessionBackgroundCard: View {
    let model: SessionModel
    let fold: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduced
    @ScaledMetric(relativeTo: .callout) private var row: CGFloat = 57
    @State private var scrolling = false
    private var rows: SessionBackgroundRows { model.backgroundRows }

    static func isShown(_ model: SessionModel) -> Bool { !model.backgroundRows.isEmpty }

    private func choose(_ row: SessionBackgroundRows.Row) {
        switch row.opens {
        case .helper(let id): model.open(helper: id)
        case .task(let id): model.open(task: id)
        case .nothing: break
        }
    }

    var body: some View {
        SessionCard(radius: SessionCardMetrics.radius, spacing: 0, padding: EdgeInsets()) {
            VStack(spacing: 0) {
                head
                list
            }
            .clipShape(.rect(cornerRadius: SessionCardMetrics.radius))
            .geometryGroup()
        }
        .animation(reduced ? nil : .snappy(duration: 0.25), value: rows.ids)
        .accessibilityIdentifier("background-card")
    }

    /// Four rows stand there whole. Of a fifth you see the beginning, so that it is clear that the card scrolls.
    private var list: some View {
        ScrollView {
            VStack(spacing: 0) {
                lines(rows.agents)
                if !rows.agents.isEmpty, !rows.tasks.isEmpty { second }
                lines(rows.tasks)
            }
            .padding(.bottom, 6)
        }
        .scrollBounceBehavior(.basedOnSize)
        .onScrollPhaseChange { _, phase in scrolling = phase != .idle }
        .frame(maxHeight: min(row * 4.5 + (rows.agents.isEmpty || rows.tasks.isEmpty ? 0 : 36), 340)).fixedSize(horizontal: false, vertical: true)
        .padding(.top, -2)
    }

    private var head: some View {
        let title = SessionHelperWords.background(agents: rows.agents.count, tasks: rows.tasks.count, folded: false)
        return Button(action: fold) {
            HStack(spacing: 8) {
                Text(verbatim: title).boardFont(16, weight: .semibold, relativeTo: .callout).foregroundStyle(ZerosColor.ink)
                    .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Image("lucide-chevron-down").font(.footnote).foregroundStyle(ZerosColor.quiet)
            }
            .frame(minHeight: 28)
            .padding(.top, 12).padding(.bottom, 4)
            .padding(.leading, 16).padding(.trailing, 14)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: title))
        .accessibilityValue("Expanded")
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

    private func lines(_ rows: [SessionBackgroundRows.Row]) -> some View {
        ForEach(rows) { row in
            Group {
                if row.opens == .nothing {
                    line(row).accessibilityElement(children: .ignore)
                } else {
                    Button { choose(row) } label: { line(row) }.buttonStyle(.plain)
                }
            }
            .accessibilityLabel(Text(verbatim: row.name))
            .accessibilityValue(Text(verbatim: row.line))
            .accessibilityIdentifier("background-" + row.id)
            .transition(.opacity)
        }
    }

    private func line(_ row: SessionBackgroundRows.Row) -> some View {
        SessionHelperRow(name: row.name, line: row.line, since: row.since, onGlass: true, opens: row.opens != .nothing) {
            let first = rows.agents.first ?? rows.tasks.first
            if !scrolling && row.id == first?.id && model.animatesDock { SessionQueueLoader(side: 14) }
            else { RunStream(phase: 0, since: nil, side: 14) }
        }
        .padding(.vertical, 8).padding(.leading, 16).padding(.trailing, 14)
        .contentShape(.rect)
    }
}
