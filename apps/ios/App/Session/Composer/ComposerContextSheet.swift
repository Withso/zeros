import SwiftUI
import ZerosCore

/// How much of the agent's plan is used.
nonisolated struct ComposerPlanUsage: Equatable, Sendable {
    struct Limit: Equatable, Sendable {
        /// "5 hours", "This week".
        let name: String
        let percent: Int
        /// "Starts again at 4:00 PM".
        let note: String?
    }

    /// "Claude".
    let agent: String
    let limits: [Limit]

    static func reading(_ agent: CloudAgentOptions.Agent?, now: Date = .now) -> Self? {
        guard let agent, agent.available, let usage = agent.usage, usage.provider == agent.id,
              let windows = usage.windows else { return nil }
        let limits = ["five-hour", "weekly"].compactMap { id -> Limit? in
            guard let window = windows.first(where: { $0.id == id }),
                  let used = window.usedPercent, (0...100).contains(used),
                  now.timeIntervalSince1970 - Double(window.observedAt) / 1000 < 300 else { return nil }
            let weekly = id == "weekly"
            var note: String?
            if let reset = window.resetsAt {
                let date = Date(timeIntervalSince1970: Double(reset) / 1000)
                guard date > now else { return nil }
                let time = date.formatted(date: .omitted, time: .shortened)
                note = weekly ? String(localized: "Starts again on \(date.formatted(.dateTime.weekday(.wide))), \(time)")
                              : String(localized: "Starts again at \(time)")
            }
            return Limit(name: weekly ? String(localized: "This week") : String(localized: "5 hours"),
                         percent: Int(used.rounded()), note: note)
        }
        return limits.isEmpty ? nil : Self(agent: agent.name, limits: limits)
    }
}

/// How full the agent's memory of this chat is, and what is left of your plan.
struct ComposerContextSheet: View {
    let usage: SessionUsage?
    /// Nil while the server doesn't say.
    var plan: ComposerPlanUsage?
    /// Nil where the agent can't make room now.
    var compact: (() -> Void)?

    var body: some View {
        ComposerMenuSheet(title: "Context and limits") {
            VStack(alignment: .leading, spacing: 8) {
                VStack(alignment: .leading, spacing: 0) {
                    UsageRow(name: Text("This chat"), percent: usage?.percent, note: usage?.text())
                        .accessibilityIdentifier("context-chat")
                    if let compact { compactRow(compact) }
                }
                if let plan {
                    Text("Your \(plan.agent) plan").boardFont(14).foregroundStyle(ZerosColor.secondary)
                        .accessibilityAddTraits(.isHeader)
                        .padding(.horizontal, 6).padding(.top, 10)
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(plan.limits, id: \.name) { limit in
                            UsageRow(name: Text(verbatim: limit.name), percent: limit.percent, note: limit.note)
                        }
                    }
                }
            }
        }
    }

    private func compactRow(_ compact: @escaping () -> Void) -> some View {
        Button(action: compact) {
            Text("Compact now").font(.body).foregroundStyle(ZerosColor.ink)
                .padding(.horizontal, 6).padding(.vertical, 14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("context-compact")
    }
}

/// A name, how much of it is used, and a line below. Each part is left out while nobody has said it.
private struct UsageRow: View {
    let name: Text
    let percent: Int?
    let note: String?
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
                : AnyLayout(HStackLayout(alignment: .firstTextBaseline))
            layout {
                name.font(.body).foregroundStyle(ZerosColor.ink).frame(maxWidth: .infinity, alignment: .leading)
                if let percent {
                    Text(percent, format: .percent).font(.callout).foregroundStyle(ZerosColor.secondary)
                } else if note == nil {
                    Text(verbatim: "–").font(.callout).foregroundStyle(ZerosColor.secondary).accessibilityHidden(true)
                }
            }
            if let percent { bar(percent) }
            if let note { Text(verbatim: note).boardFont(14).foregroundStyle(ZerosColor.secondary) }
        }
        .padding(.horizontal, 6).padding(.vertical, 14)
        .accessibilityElement(children: .combine)
    }

    private func bar(_ percent: Int) -> some View {
        Capsule().fill(ZerosColor.ink.opacity(0.12)).frame(height: 6)
            .overlay(alignment: .leading) {
                GeometryReader { space in
                    // The Mac's steps for a plan.
                    Capsule().fill(percent < 80 ? ZerosColor.ink : Color(percent < 100 ? "yellow-text" : "red-text"))
                        .frame(width: space.size.width * CGFloat(percent) / 100)
                }
            }
            .accessibilityHidden(true)
    }
}
