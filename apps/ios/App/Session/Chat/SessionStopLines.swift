import Foundation
import ZerosCore

/// The chat's quiet lines about a Stop, by the thing each one stands under. `SessionStopMarks` has the rules; here is
/// what it needs from the chat.
nonisolated enum SessionStopLines {
    /// When the lines have to be worked out again.
    struct Reason: Equatable, Sendable {
        let revision: Int
        let items: Int
        let stops: [Date]
        let elsewhere: Set<String>
        /// Your messages that the chat doesn't have yet.
        let taken: [String]
    }

    struct Report: Sendable {
        var lines: [String: String] = [:]
        /// From a cancelled opening to the last row shown before the Stop.
        var anchors: [String: String] = [:]
    }

    @concurrent static func lines(_ items: [SessionItem], _ snapshot: TranscriptSnapshot?, stops: [Date],
                                  elsewhere: Set<String>) async -> Report {
        report(items, snapshot, stops: stops, elsewhere: elsewhere)
    }

    static func all(_ items: [SessionItem], _ snapshot: TranscriptSnapshot?, stops: [Date], elsewhere: Set<String>) -> [String: String] {
        report(items, snapshot, stops: stops, elsewhere: elsewhere).lines
    }

    private static func report(_ items: [SessionItem], _ snapshot: TranscriptSnapshot?, stops: [Date], elsewhere: Set<String>) -> Report {
        let rows = (snapshot?.rows.values.map { ($0.msgId, $0.payload, $0.createdAt) } ?? [])
            + (snapshot?.turnOpenings.values.map { ($0.msgId, $0.payload, $0.createdAt) } ?? [])
        let messages = Set(items.compactMap { if case .message(let message) = $0 { message.id } else { nil } })
        var summaries: [String: SessionRow.Fields] = [:], joined: [String: String] = [:]
        for (id, payload, _) in rows where messages.contains(id) && (payload.contains("turnSummary") || payload.contains("steeredTurnId")) {
            let fields = SessionRow(id: id, kind: "text", payload: payload, createdAt: nil).fields
            summaries[id] = fields["turnSummary"]?.objectValue
            joined[id] = fields["steeredTurnId"]?.text
        }
        guard !stops.isEmpty || !summaries.isEmpty else { return Report() }
        let times = Dictionary(rows.map { ($0.0, $0.2) }, uniquingKeysWith: { first, _ in first })
        let grouped = turns(items, times, summaries, joined)
        let marks = SessionStopMarks.marks(turns: grouped, stops: stops, elsewhere: elsewhere)
        var report = Report(lines: marks.mapValues(\.text))
        for turn in grouped where turn.cancelled {
            if let first = turn.entries.first, let last = turn.entries.last(where: { marks[$0.id] != nil }) {
                report.anchors[first.id] = last.id
            }
        }
        return report
    }

    private static func turns(_ items: [SessionItem], _ times: [String: Int], _ summaries: [String: SessionRow.Fields],
                              _ joined: [String: String]) -> [SessionStopMarks.Turn] {
        var turns: [SessionStopMarks.Turn] = [], entries: [SessionStopMarks.Turn.Entry] = [], message: String?
        func close() {
            guard !entries.isEmpty else { return }
            let summary = message.flatMap { summaries[$0] }
            let status = summary?["status"]?.text
            turns.append(SessionStopMarks.Turn(entries: entries, cancelled: status == "cancelled",
                                               endedAt: summary?["endedAt"]?.integer, completed: status == "completed"))
            entries = []
        }
        for item in items {
            if case .message(let sent) = item, joined[sent.id] == nil || joined[sent.id] != message {
                close()
                message = sent.id
            }
            entries.append(SessionStopMarks.Turn.Entry(id: item.id, at: time(item, times)))
        }
        close()
        return turns
    }

    private static func time(_ item: SessionItem, _ times: [String: Int]) -> Int? {
        switch item {
        case .work(let work): work.steps.lazy.compactMap { times[$0.id] ?? $0.startedAt }.last
        case .helpers(let helpers): times[helpers.id] ?? helpers.helpers.lazy.compactMap { times[$0.id] ?? $0.startedAt }.last
        case .message(let message): times[message.id] ?? message.sentAt
        default: times[item.id]
        }
    }

    /// The newest user message that visibly joined this opening, including one from another device.
    static func latestSteer(_ snapshot: TranscriptSnapshot?, into opening: String) -> String? {
        guard let snapshot else { return nil }
        for index in snapshot.rows.keys.sorted(by: >) {
            guard let item = snapshot.rows[index], item.kind == "text" else { continue }
            if item.msgId == opening { break }
            guard item.payload.contains("steeredTurnId") else { continue }
            let row = SessionRow(id: item.msgId, kind: item.kind, payload: item.payload, createdAt: item.createdAt)
            if row.parent == nil, row.isYours, row.fields["steeredTurnId"]?.text == opening { return item.msgId }
        }
        return nil
    }

    /// For a turn started elsewhere there may be no local receipt. A follow-up names the message that began it.
    static func latest(_ snapshot: TranscriptSnapshot?) -> (id: String, result: CloudPromptState?)? {
        guard let snapshot else { return nil }
        var expected: String?
        func opening(_ id: String, _ kind: String, _ payload: String) -> (String, CloudPromptState?)? {
            guard kind == "text", payload.contains("user") else { return nil }
            let row = SessionRow(id: id, kind: kind, payload: payload, createdAt: nil)
            guard row.parent == nil, row.isYours else { return nil }
            if let steer = row.fields["steeredTurnId"]?.text {
                expected = expected ?? steer
                return nil
            }
            guard expected == nil || expected == id else { return nil }
            let result = row.fields["turnSummary"]?.objectValue?["status"]?.text.flatMap(CloudPromptState.init(rawValue:))
            return (id, result?.isTerminal == true ? result : nil)
        }
        for index in snapshot.rows.keys.sorted(by: >) {
            if let row = snapshot.rows[index], let found = opening(row.msgId, row.kind, row.payload) { return found }
            if let row = snapshot.turnOpenings[index], let found = opening(row.msgId, row.kind, row.payload) { return found }
        }
        return expected.map { ($0, nil) }
    }
}
