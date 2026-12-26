import SwiftUI
import ZerosCore

/// What an answer took, in the groups its sheet shows. A value the chat doesn't have leaves its row out.
nonisolated struct SessionDetails: Equatable {
    struct Row: Equatable, Identifiable {
        let label: String
        let value: String
        var id: String { label }
    }

    let run: [Row]
    let tokens: [Row]
    let cost: [Row]

    var isEmpty: Bool { run.isEmpty && tokens.isEmpty && cost.isEmpty }

    init(_ turn: SessionTurn, options: CloudAgentOptions?, when: SessionWhen = SessionWhen()) {
        let model = SessionNames.model(turn.model, of: turn.agent, in: options)
        let models = [model, SessionNames.effort(turn.effort)].compactMap { $0 }
        run = Self.rows([
            (String(localized: "Agent"), SessionNames.agent(turn.agent, in: options)),
            (String(localized: "Model"), models.isEmpty ? nil : models.joined(separator: ", ")),
            (String(localized: "Started"), turn.startedAt.map { when.moment(Self.date($0)) }),
            (String(localized: "Worked for"), Self.worked(turn)),
        ])
        tokens = Self.rows([
            (String(localized: "Read"), turn.read.map { $0.formatted(.number.locale(when.locale)) }),
            (String(localized: "From the cache"), turn.cached.map { $0.formatted(.number.locale(when.locale)) }),
            (String(localized: "Written"), turn.written.map { $0.formatted(.number.locale(when.locale)) }),
        ])
        cost = Self.rows([(String(localized: "Cost"), turn.dollars.flatMap { Self.price($0, when.locale) })])
    }

    private static func rows(_ values: [(String, String?)]) -> [Row] {
        values.compactMap { label, value in value.map { Row(label: label, value: $0) } }
    }

    private static func date(_ milliseconds: Int) -> Date { Date(timeIntervalSince1970: Double(milliseconds) / 1000) }

    private static func worked(_ turn: SessionTurn) -> String? {
        guard let start = turn.startedAt, let end = turn.endedAt, end >= start else { return nil }
        return runDuration(milliseconds: max(end - start, 1000))
    }

    /// Something that cost less than a cent didn't cost nothing.
    private static func price(_ dollars: Double, _ locale: Locale) -> String? {
        guard dollars >= 0, dollars.isFinite else { return nil }
        let style = FloatingPointFormatStyle<Double>.Currency(code: "USD", locale: locale)
        if dollars > 0, dollars < 0.01 { return String(localized: "Less than \(0.01.formatted(style))") }
        return dollars.formatted(style)
    }
}

/// "Details" of an answer: Apple's own list, half high.
struct SessionDetailsSheet: View {
    let details: SessionDetails

    var body: some View {
        SessionSheet(title: String(localized: "Details"), detents: [.fraction(0.7), .large]) {
            List {
                if !details.run.isEmpty { Section { rows(details.run) } }
                if !details.tokens.isEmpty {
                    Section { rows(details.tokens) } header: {
                        Text("Tokens").boardFont(14).foregroundStyle(ZerosColor.secondary).textCase(nil)
                    }
                }
                if !details.cost.isEmpty { Section { rows(details.cost) } }
            }
            .listStyle(.insetGrouped)
            .listSectionSpacing(14)
            .contentMargins(.top, 8, for: .scrollContent)
        }
        .accessibilityIdentifier("answer-details")
    }

    private func rows(_ rows: [SessionDetails.Row]) -> some View {
        ForEach(rows) { row in
            LabeledContent {
                Text(verbatim: row.value).font(.callout).foregroundStyle(ZerosColor.secondary)
            } label: {
                Text(verbatim: row.label).font(.body).foregroundStyle(ZerosColor.ink)
            }
            .accessibilityElement(children: .combine)
        }
    }
}
