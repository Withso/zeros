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

    @concurrent static func lines(_ items: [SessionItem], _ snapshot: TranscriptSnapshot?, stops: [Date],
                                  elsewhere: Set<String>) async -> [String: String] {
        all(items, snapshot, stops: stops, elsewhere: elsewhere)
    }

    static func all(_ items: [SessionItem], _ snapshot: TranscriptSnapshot?, stops: [Date], elsewhere: Set<String>) -> [String: String] {
        let rows = (snapshot?.rows.values.map { ($0.msgId, $0.payload, $0.createdAt) } ?? [])
            + (snapshot?.turnOpenings.values.map { ($0.msgId, $0.payload, $0.createdAt) } ?? [])
        let messages = Set(items.compactMap { if case .message(let message) = $0 { message.id } else { nil } })
        var ends: [String: Int?] = [:]
        // Most turns weren't stopped: only what looks like one is read.
        for (id, payload, _) in rows where messages.contains(id) && payload.contains("\"cancelled\"") {
            if let end = cancelled(payload) { ends[id] = end }
        }
        guard !stops.isEmpty || !ends.isEmpty else { return [:] }
        let times = Dictionary(rows.map { ($0.0, $0.2) }, uniquingKeysWith: { first, _ in first })
        return SessionStopMarks.marks(turns: turns(items, times, ends), stops: stops, elsewhere: elsewhere).mapValues(\.text)
    }

    private static func turns(_ items: [SessionItem], _ times: [String: Int], _ ends: [String: Int?]) -> [SessionStopMarks.Turn] {
        var turns: [SessionStopMarks.Turn] = [], entries: [SessionStopMarks.Turn.Entry] = [], message: String?
        func close() {
            guard !entries.isEmpty else { return }
            let end = message.flatMap { ends[$0] }
            turns.append(SessionStopMarks.Turn(entries: entries, cancelled: end != nil, endedAt: end ?? nil))
            entries = []
        }
        for item in items {
            if case .message(let sent) = item {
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

    /// When a stopped turn ended. Nil for one that wasn't stopped.
    private static func cancelled(_ payload: String) -> Int?? {
        let fields = try? JSONDecoder().decode([String: CloudJSONValue].self, from: Data(payload.utf8))
        guard case .object(let summary) = fields?["turnSummary"], summary["status"]?.text == "cancelled" else { return nil }
        return .some(summary["endedAt"]?.integer)
    }
}
