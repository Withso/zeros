import Foundation

/// Where the chat's quiet line about a Stop stands, and which one it is. Pure: the chat draws the line itself.
nonisolated enum SessionStopMarks {
    enum Words: Equatable {
        case byYou, elsewhere
        /// The turn was cancelled, and this phone doesn't know from where.
        case stopped

        var text: String {
            switch self {
            case .byYou: String(localized: "Stopped by you")
            case .elsewhere: String(localized: "Stopped on another device")
            case .stopped: String(localized: "Stopped")
            }
        }
    }

    /// A message and what the agent did for it, as the chat draws it.
    struct Turn {
        struct Entry {
            let id: String
            /// When the row was stored, in milliseconds.
            let at: Int?
        }

        /// In the chat's order, the message first.
        let entries: [Entry]
        /// The message's `turnSummary.status` is "cancelled".
        let cancelled: Bool
        /// The message's `turnSummary.endedAt`, in milliseconds.
        let endedAt: Int?
        var completed = false
    }

    /// The line after each entry that has one. `stops`: when Stops from this phone took. `elsewhere`: the messages whose
    /// turns were stopped on another device.
    static func marks(turns: [Turn], stops: [Date], elsewhere: Set<String>) -> [String: Words] {
        var own: [Int: Int] = [:]
        for stop in stops.map(milliseconds) {
            if let turn = holder(of: stop, in: turns, elsewhere: elsewhere) { own[turn] = max(stop, own[turn] ?? stop) }
        }
        var marks: [String: Words] = [:]
        for (index, turn) in turns.enumerated() {
            if let stop = own[index], !turn.completed {
                if let id = end(of: turn, stop: stop) { marks[id] = .byYou }
            } else if turn.cancelled, let id = end(of: turn, stop: nil) {
                marks[id] = turn.entries.contains { elsewhere.contains($0.id) } ? .elsewhere : .stopped
            }
        }
        return marks
    }

    private static func milliseconds(_ date: Date) -> Int { Int((date.timeIntervalSince1970 * 1000).rounded(.down)) }

    /// The newest turn with a row stored by then. Nil for one before everything the chat has loaded. You can tap Stop
    /// while your message is still on its way: then it ended the turn that began a moment later,
    /// unless another device is known to have ended that one.
    private static func holder(of time: Int, in turns: [Turn], elsewhere: Set<String>) -> Int? {
        let last = turns.lastIndex { $0.entries.contains { ($0.at ?? .max) <= time } }, next = last.map { $0 + 1 } ?? 0
        guard last.map({ !turns[$0].cancelled }) ?? true, next < turns.count, turns[next].cancelled,
              let began = turns[next].entries.first?.at, began - time < 10_000,
              !turns[next].entries.contains(where: { elsewhere.contains($0.id) }) else { return last }
        return next
    }

    /// The newest entry stored before the Stop. An agent writes on for a second or two until it has really stopped, so
    /// once the turn's end is known, that counts. What came later is the work of a background task and stands below.
    private static func end(of turn: Turn, stop: Int?) -> String? {
        guard let end = [stop, turn.endedAt].compactMap({ $0 }).max() else { return turn.entries.last?.id }
        return (turn.entries.last { ($0.at ?? .max) <= end } ?? turn.entries.last)?.id
    }
}

/// The words of the small pill after a Stop that ended nothing.
nonisolated enum SessionStopNotice: Equatable {
    case alreadyFinished, newerTurn, notSent

    init(_ note: ChatSender.StopNote) {
        switch note {
        case .notSent: self = .notSent
        case .alreadyFinished: self = .alreadyFinished
        case .newerTurn: self = .newerTurn
        }
    }

    var text: String {
        switch self {
        case .notSent: String(localized: "Stop wasn't sent")
        case .alreadyFinished: String(localized: "Already finished")
        case .newerTurn: String(localized: "A newer turn runs")
        }
    }
}
