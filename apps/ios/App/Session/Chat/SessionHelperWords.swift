import Foundation

/// The words around helper agents and background tasks.
nonisolated enum SessionHelperWords {
    /// "4 helpers", over a card that holds several.
    static func title(_ count: Int) -> String { sessionCounted("^[\(count) helper](inflect: true)") }

    /// "1 done, 2 work, 1 failed": only what there is, in this order.
    static func summary(_ states: [SessionState]) -> String {
        func count(_ state: SessionState) -> Int { states.count { $0 == state } }
        let done = count(.done), work = count(.running), failed = count(.failed)
        return [done > 0 ? String(localized: "\(done) done") : nil,
                work == 1 ? String(localized: "1 works") : work > 1 ? String(localized: "\(work) work") : nil,
                failed > 0 ? String(localized: "\(failed) failed") : nil]
            .compactMap { $0 }.joined(separator: ", ")
    }

    /// A row's state for VoiceOver, where the eye sees a mark.
    static func state(_ state: SessionState) -> String {
        switch state {
        case .running: String(localized: "Works")
        case .done: String(localized: "Done")
        case .failed: String(localized: "Failed")
        }
    }

    static func agents(_ count: Int) -> String { sessionCounted("^[\(count) background agent](inflect: true)") }
    static func tasks(_ count: Int) -> String { sessionCounted("^[\(count) background task](inflect: true)") }

    /// The title of the card above the field. Folded, one line has to name both kinds.
    static func background(agents: Int, tasks: Int, folded: Bool) -> String {
        if agents == 0 { return self.tasks(tasks) }
        if !folded || tasks == 0 { return self.agents(agents) }
        return self.agents(agents) + ", " + sessionCounted("^[\(tasks) task](inflect: true)")
    }
}
