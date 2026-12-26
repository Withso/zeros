import Foundation
import ZerosCore

/// The steps, words and cards of one chat, or of one helper, put together from top to bottom.
nonisolated struct SessionFeed {
    private(set) var items: [SessionItem] = []
    /// The steps since the last thing that stands in the chat.
    private(set) var pending: [SessionStep] = []
    /// A row's own id that a group or card already goes by.
    private let known: Set<String>
    private(set) var used: Set<String> = []

    init(known: Set<String>) { self.known = known }

    mutating func add(_ step: SessionStep) { pending.append(step) }

    /// What stands in the chat ends the group before it.
    mutating func add(_ item: SessionItem) {
        close()
        items.append(item)
    }

    mutating func close() {
        guard let work = work() else { return }
        items.append(.work(work))
        pending = []
    }

    /// The steps that wait for your answer stand above the field, so they aren't in the chat yet.
    mutating func leaveOutRunning() { pending.removeAll { $0.state == .running } }

    /// The group is the live line's now.
    mutating func hand() { pending = [] }

    /// The group as it is now. Its id is its first step's. When older rows come in front of it, it keeps the one it had.
    mutating func work() -> SessionWork? {
        guard let first = pending.first else { return nil }
        let id = pending.first { known.contains($0.id) }?.id ?? first.id
        used.insert(id)
        return SessionWork(id: id, steps: pending, title: SessionWorkTitle.make(pending))
    }

    /// Helpers that were started one after another share a card. A message to one of them doesn't part them.
    mutating func add(_ helper: SessionHelper) {
        if case .helpers(let card)? = items.last, pending.allSatisfy({ $0.kind == .helper }) {
            let helpers = card.helpers + [helper]
            items[items.count - 1] = .helpers(SessionHelpers(id: id(of: helpers), helpers: helpers))
        } else {
            add(.helpers(SessionHelpers(id: id(of: [helper]), helpers: [helper])))
        }
    }

    private mutating func id(of helpers: [SessionHelper]) -> String {
        let id = helpers.first { known.contains($0.id) }?.id ?? helpers[0].id
        used.insert(id)
        return id
    }
}

/// What the page remembers between two of its versions, so that only what changed is worked out again.
nonisolated struct SessionPageMemory {
    private var steps: [String: SessionStep?] = [:]
    /// The ids that groups and cards of helpers go by.
    fileprivate(set) var groups: Set<String> = []

    mutating func step(_ row: SessionRow) -> SessionStep? {
        if let step = steps[row.id], let step, step.row == row { return step }
        let step = SessionStepReader.step(row)
        steps[row.id] = step
        return step
    }

    mutating func keep(groups: Set<String>) { self.groups = groups }
}
